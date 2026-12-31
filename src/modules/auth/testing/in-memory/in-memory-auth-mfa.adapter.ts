import type { QueueEmailDeliveryRequestInput } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type {
  AuthMfaFactorRecord,
  AuthMfaRepositoryPort,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { recoveryCodesVersion } from '@/modules/auth/mfa/application/mfa-policy';
import type { InMemoryAuthState } from './in-memory-auth.state';

export class InMemoryAuthMfaAdapter implements AuthMfaRepositoryPort {
  constructor(private readonly state: InMemoryAuthState) {}

  async readRecoveryCodeStatus(userId: string) {
    const factor = this.state.mfaFactors.get(userId);
    if (
      factor?.status !== 'enabled' ||
      this.state.accounts.get(userId)?.status !== 'active'
    ) {
      return undefined;
    }
    return {
      remaining: this.state.recoveryCodes.get(userId)?.size ?? 0,
      version: recoveryCodesVersion(
        factor.factorId,
        factor.recoveryCodesRevision ?? 0n,
      ),
    };
  }

  async replaceRecoveryCodes(
    input: Parameters<AuthMfaRepositoryPort['replaceRecoveryCodes']>[0],
  ) {
    const account = this.state.accounts.get(input.userId);
    const factor = this.state.mfaFactors.get(input.userId);
    if (
      account?.status !== 'active' ||
      account.email !== input.email ||
      account.passwordHash !== input.expectedPasswordHash ||
      factor?.status !== 'enabled' ||
      factor.factorId !== input.factorId
    ) {
      return 'invalid';
    }
    const revision = factor.recoveryCodesRevision ?? 0n;
    if (recoveryCodesVersion(factor.factorId, revision) !== input.version) {
      // The same TOTP step is the one already consumed and the version has
      // advanced since: the caller's own committed regeneration, whose
      // response was lost.
      return factor.lastTotpStep === input.totpStep
        ? 'already_regenerated'
        : 'stale';
    }
    if (input.totpStep <= (factor.lastTotpStep ?? -1)) return 'invalid';
    factor.lastTotpStep = input.totpStep;
    factor.recoveryCodesRevision = revision + 1n;
    this.state.recoveryCodes.set(
      input.userId,
      new Set(input.recoveryCodeHashes),
    );
    this.state.emailDeliveryRequests.push(input.emailDelivery);
    return 'replaced';
  }

  async findActiveFactor(
    userId: string,
  ): Promise<AuthMfaFactorRecord | undefined> {
    const factor = this.state.mfaFactors.get(userId);
    return factor?.status === 'enabled'
      ? {
          factorId: factor.factorId,
          userId,
          email: factor.email,
          keyId: 'memory',
          ciphertext: factor.secret,
        }
      : undefined;
  }

  async findPendingFactor(
    userId: string,
  ): Promise<AuthMfaFactorRecord | undefined> {
    const factor = this.state.mfaFactors.get(userId);
    return factor?.status === 'pending'
      ? {
          factorId: factor.factorId,
          userId,
          email: factor.email,
          keyId: 'memory',
          ciphertext: factor.secret,
        }
      : undefined;
  }

  async savePendingFactor(input: {
    readonly factorId: string;
    readonly userId: string;
    readonly expectedPasswordHash: string;
    readonly keyId: string;
    readonly ciphertext: string;
    readonly now: Date;
  }): Promise<boolean> {
    const account = this.state.accounts.get(input.userId);
    if (
      account?.status !== 'active' ||
      account.passwordHash !== input.expectedPasswordHash
    )
      return false;
    if (this.state.mfaFactors.get(input.userId)?.status === 'enabled')
      return false;
    this.state.mfaFactors.set(input.userId, {
      factorId: input.factorId,
      status: 'pending',
      email: account.email,
      secret: input.ciphertext,
    });
    return true;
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
    const account = this.state.accounts.get(input.userId);
    const factor = this.state.mfaFactors.get(input.userId);
    if (
      account?.status !== 'active' ||
      account.email !== input.email ||
      factor?.status !== 'pending' ||
      factor.factorId !== input.factorId
    ) {
      return false;
    }
    factor.status = 'enabled';
    factor.lastTotpStep = input.totpStep;
    this.state.recoveryCodes.set(
      input.userId,
      new Set(input.recoveryCodeHashes),
    );
    this.state.emailDeliveryRequests.push(input.emailDelivery);
    return true;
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
    const account = this.state.accounts.get(input.userId);
    if (
      account?.status !== 'active' ||
      account.email !== input.email ||
      (input.expectedPasswordHash !== undefined &&
        account.passwordHash !== input.expectedPasswordHash)
    ) {
      return false;
    }
    const factor = this.state.mfaFactors.get(input.userId);
    if (factor === undefined) return input.factorId === undefined;
    if (factor.status !== 'enabled' || factor.factorId !== input.factorId) {
      return false;
    }
    if (
      input.totpStep !== undefined &&
      input.totpStep <= (factor.lastTotpStep ?? -1)
    ) {
      return false;
    }
    this.state.mfaFactors.delete(input.userId);
    this.state.recoveryCodes.delete(input.userId);
    for (const [hash, session] of this.state.refreshTokens) {
      if (session.userId === input.userId && session.revokedAt === undefined) {
        this.state.refreshTokens.set(hash, {
          ...session,
          revokedAt: input.now,
        });
      }
    }
    for (const session of this.state.webSessions.values()) {
      if (session.userId === input.userId && session.revokedAt === undefined) {
        session.revokedAt = input.now;
      }
    }
    if (input.emailDelivery !== undefined) {
      this.state.emailDeliveryRequests.push(input.emailDelivery);
    }
    return true;
  }
}
