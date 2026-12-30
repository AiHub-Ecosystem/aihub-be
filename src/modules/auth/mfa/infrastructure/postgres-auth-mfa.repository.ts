import { internalError } from '@/common/errors/app-error';
import {
  type EmailOutboxPort,
  type QueueEmailDeliveryRequestInput,
} from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type {
  AuthMfaFactorRecord,
  AuthMfaRepositoryPort,
  RecoveryCodeStatus,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import {
  isTotpStepAccepted,
  recoveryCodesVersion,
} from '@/modules/auth/mfa/application/mfa-policy';
import { createEmailDeliveryTransaction } from '@/modules/auth/public/email-outbox';
import { claimTotpStep } from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';
import {
  LOCK_ACCOUNT_SQL,
  lockActivePasswordIdentity,
} from '@/modules/auth/shared/infrastructure/local-auth-statements';
import {
  type AuthRepositoryClient,
  type AuthTransactionClient,
  authDatabaseNow,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import { revokeUserWebSessions } from '@/modules/auth/shared/infrastructure/web-session-statements';
import { recordSecurityJournalEntry } from '@/modules/persistence/persistence.module';

export class PostgresAuthMfaRepository implements AuthMfaRepositoryPort {
  constructor(
    private readonly client: AuthRepositoryClient,
    private readonly emailOutbox: EmailOutboxPort,
  ) {}

  async readRecoveryCodeStatus(
    userId: string,
  ): Promise<RecoveryCodeStatus | undefined> {
    const [factor] = await authQueryRows<{
      factor_id: string;
      recovery_codes_revision: string;
      remaining: number;
    }>(
      this.client,
      `SELECT factor.factor_id, factor.recovery_codes_revision::text,
              (SELECT count(*)::int FROM user_mfa_recovery_codes
               WHERE user_account_id = factor.user_account_id AND consumed_at IS NULL) AS remaining
       FROM user_mfa_factors AS factor
       JOIN user_accounts AS account ON account.id = factor.user_account_id
       WHERE factor.user_account_id = $1 AND factor.status = 'enabled'
         AND account.status = 'active'`,
      [userId],
    );
    return factor === undefined
      ? undefined
      : {
          remaining: factor.remaining,
          version: recoveryCodesVersion(
            factor.factor_id,
            BigInt(factor.recovery_codes_revision),
          ),
        };
  }

  async replaceRecoveryCodes(
    input: Parameters<AuthMfaRepositoryPort['replaceRecoveryCodes']>[0],
  ): ReturnType<AuthMfaRepositoryPort['replaceRecoveryCodes']> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: account, password identity, then MFA factor and codes (ADR-0107).
      const identity = await lockActivePasswordIdentity(
        transaction,
        input.userId,
      );
      if (
        identity?.canonicalEmail !== input.email ||
        identity.passwordHash !== input.expectedPasswordHash
      ) {
        return 'invalid';
      }
      const factor = await transaction.userMfaFactor.findUnique({
        where: { userAccountId: input.userId },
        select: {
          factorId: true,
          status: true,
          recoveryCodesRevision: true,
          lastTotpStep: true,
        },
      });
      if (factor?.status !== 'enabled' || factor.factorId !== input.factorId)
        return 'invalid';
      if (
        recoveryCodesVersion(factor.factorId, factor.recoveryCodesRevision) !==
        input.version
      ) {
        // The same TOTP step is the one already consumed and the version has
        // advanced since: this is the caller's own committed regeneration whose
        // response was lost, not another tab working from a superseded set.
        return factor.lastTotpStep === BigInt(input.totpStep)
          ? 'already_regenerated'
          : 'stale';
      }
      if (
        !(await claimTotpStep(
          transaction,
          input.userId,
          factor.factorId,
          input.totpStep,
        ))
      ) {
        return 'invalid';
      }
      await this.writeRecoveryCodes(transaction, input);
      await transaction.userMfaFactor.update({
        where: { factorId: factor.factorId },
        data: {
          recoveryCodesRevision: { increment: 1n },
          updatedAt: input.now,
        },
      });
      await this.insertEmailDelivery(
        transaction,
        input.emailDelivery,
        input.userId,
      );
      await recordSecurityJournalEntry(transaction, {
        act: 'mfa.recovery_codes_regenerated',
        userAccountId: input.userId,
        state: {},
      });
      return 'replaced';
    });
  }

  async findActiveFactor(
    userId: string,
  ): Promise<AuthMfaFactorRecord | undefined> {
    return this.findFactor(userId, 'enabled');
  }

  async findPendingFactor(
    userId: string,
  ): Promise<AuthMfaFactorRecord | undefined> {
    return this.findFactor(userId, 'pending');
  }

  async savePendingFactor(input: {
    readonly factorId: string;
    readonly userId: string;
    readonly expectedPasswordHash: string;
    readonly keyId: string;
    readonly ciphertext: string;
    readonly now: Date;
  }): Promise<boolean> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: account, password identity, then MFA factor (ADR-0107).
      const identity = await lockActivePasswordIdentity(
        transaction,
        input.userId,
      );
      if (identity?.passwordHash !== input.expectedPasswordHash) {
        return false;
      }

      const existing = await authQueryRows(
        transaction,
        'SELECT status FROM user_mfa_factors WHERE user_account_id = $1 FOR UPDATE',
        [input.userId],
      );
      if (existing[0]?.['status'] === 'enabled') return false;
      if (existing.length > 0) {
        await transaction.userMfaFactor.updateMany({
          where: { userAccountId: input.userId },
          data: {
            factorId: input.factorId,
            secretKeyId: input.keyId,
            secretCiphertext: input.ciphertext,
            status: 'pending',
            updatedAt: input.now,
          },
        });
      } else {
        await transaction.userMfaFactor.create({
          data: {
            factorId: input.factorId,
            userAccountId: input.userId,
            secretKeyId: input.keyId,
            secretCiphertext: input.ciphertext,
            status: 'pending',
            createdAt: input.now,
            updatedAt: input.now,
          },
        });
      }
      return true;
    });
  }

  async confirmFactor(input: {
    readonly factorId: string;
    readonly userId: string;
    readonly email: string;
    readonly totpStep: number;
    readonly recoveryCodeHashes: readonly string[];
    readonly emailDelivery: QueueEmailDeliveryRequestInput;
    readonly now: Date;
  }): Promise<boolean> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: account, MFA factor, then sessions (ADR-0107).
      const accounts = await authQueryRows(transaction, LOCK_ACCOUNT_SQL, [
        input.userId,
      ]);
      if (accounts[0]?.['status'] !== 'active') return false;
      const factors = await authQueryRows(
        transaction,
        `SELECT factor_id FROM user_mfa_factors
         WHERE user_account_id = $1 AND status = 'pending' FOR UPDATE`,
        [input.userId],
      );
      if (factors[0]?.['factor_id'] !== input.factorId) return false;
      const identity = await transaction.authIdentity.findFirst({
        where: { userAccountId: input.userId, provider: 'password' },
        select: { canonicalEmail: true },
      });
      if (identity?.canonicalEmail !== input.email) return false;
      // The code was matched before the locks above, which may have waited.
      if (
        !isTotpStepAccepted(input.totpStep, await authDatabaseNow(transaction))
      ) {
        return false;
      }

      await transaction.userMfaFactor.updateMany({
        where: { userAccountId: input.userId },
        data: {
          status: 'enabled',
          lastTotpStep: BigInt(input.totpStep),
          updatedAt: input.now,
        },
      });
      await this.writeRecoveryCodes(transaction, input);
      await this.revokeSessions(transaction, input.userId, input.now);
      await this.insertEmailDelivery(
        transaction,
        input.emailDelivery,
        input.userId,
      );
      await recordSecurityJournalEntry(transaction, {
        act: 'mfa.factor_enabled',
        userAccountId: input.userId,
        state: {},
      });
      return true;
    });
  }

  async removeFactor(input: {
    readonly factorId: string | undefined;
    readonly userId: string;
    readonly email: string;
    readonly expectedPasswordHash?: string;
    readonly totpStep?: number;
    readonly emailDelivery: QueueEmailDeliveryRequestInput | undefined;
    readonly now: Date;
  }): Promise<boolean> {
    return authTransaction(this.client, async (transaction) => {
      // Lock order: account, password identity, MFA factor, then sessions (ADR-0107).
      const identity = await lockActivePasswordIdentity(
        transaction,
        input.userId,
      );
      if (
        identity?.canonicalEmail !== input.email ||
        (input.expectedPasswordHash !== undefined &&
          identity.passwordHash !== input.expectedPasswordHash)
      ) {
        return false;
      }
      const factors = await authQueryRows(
        transaction,
        `SELECT factor_id FROM user_mfa_factors
         WHERE user_account_id = $1 AND status = 'enabled' FOR UPDATE`,
        [input.userId],
      );
      const factorId = factors[0]?.['factor_id'];
      if (factorId === undefined) return input.factorId === undefined;
      if (factorId !== input.factorId) return false;
      if (
        input.totpStep !== undefined &&
        !(await claimTotpStep(
          transaction,
          input.userId,
          input.factorId,
          input.totpStep,
        ))
      ) {
        return false;
      }
      await transaction.userMfaFactor.deleteMany({
        where: { userAccountId: input.userId },
      });
      await transaction.userMfaRecoveryCode.deleteMany({
        where: { userAccountId: input.userId },
      });
      await this.revokeSessions(transaction, input.userId, input.now);
      if (input.emailDelivery !== undefined) {
        await this.insertEmailDelivery(
          transaction,
          input.emailDelivery,
          input.userId,
        );
      }
      await recordSecurityJournalEntry(transaction, {
        act: 'mfa.factor_removed',
        userAccountId: input.userId,
        state: {},
      });
      return true;
    });
  }

  private async revokeSessions(
    transaction: AuthTransactionClient,
    userId: string,
    now: Date,
  ): Promise<void> {
    await transaction.refreshToken.updateMany({
      where: { userAccountId: userId, revokedAt: null },
      data: { revokedAt: now },
    });
    await revokeUserWebSessions(transaction, userId, now);
  }
  private async findFactor(
    userId: string,
    status: 'pending' | 'enabled',
  ): Promise<AuthMfaFactorRecord | undefined> {
    // An active account with a password identity, or no factor at all.
    const factor = await this.client.userMfaFactor.findFirst({
      where: {
        userAccountId: userId,
        status,
        userAccount: {
          status: 'active',
          authIdentities: { some: { provider: 'password' } },
        },
      },
      select: {
        factorId: true,
        secretKeyId: true,
        secretCiphertext: true,
        userAccount: {
          select: {
            authIdentities: {
              where: { provider: 'password' },
              select: { canonicalEmail: true },
              take: 1,
            },
          },
        },
      },
    });
    if (factor === null) return undefined;
    const email = factor.userAccount.authIdentities[0]?.canonicalEmail;
    if (email === undefined) {
      throw internalError('Auth MFA factor projection is invalid');
    }
    return {
      factorId: factor.factorId,
      userId,
      email,
      keyId: factor.secretKeyId,
      ciphertext: factor.secretCiphertext,
    };
  }

  private async insertEmailDelivery(
    transaction: AuthTransactionClient,
    input: QueueEmailDeliveryRequestInput,
    userAccountId: string,
  ): Promise<void> {
    await this.emailOutbox.queue(createEmailDeliveryTransaction(transaction), {
      ...input,
      userAccountId,
    });
  }

  private async writeRecoveryCodes(
    transaction: AuthTransactionClient,
    input: {
      readonly userId: string;
      readonly recoveryCodeHashes: readonly string[];
      readonly now: Date;
    },
  ): Promise<void> {
    await transaction.userMfaRecoveryCode.deleteMany({
      where: { userAccountId: input.userId },
    });
    await transaction.userMfaRecoveryCode.createMany({
      data: input.recoveryCodeHashes.map((codeHash) => ({
        userAccountId: input.userId,
        codeHash,
        createdAt: input.now,
      })),
    });
  }
}
