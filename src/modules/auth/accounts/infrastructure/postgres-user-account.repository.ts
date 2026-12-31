import { internalError } from '@/common/errors/app-error';
import { ulid } from 'ulid';

import type {
  LoginIdentity,
  RegisterLocalAccountInput,
  UserAccountRepositoryPort,
} from '@/modules/auth/accounts/application/user-account.port';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import { createEmailDeliveryTransaction } from '@/modules/auth/public/email-outbox';
import {
  type LegalAcceptanceInsert,
  insertLegalAcceptance,
} from '@/modules/auth/public/legal-acceptance';
import { AuthIdentityConflictError } from '@/modules/auth/shared/application/auth-identity-conflict.error';
import { isAccountStatus } from '@/modules/auth/shared/infrastructure/auth-row';
import {
  LOCK_PASSWORD_IDENTITY_SQL,
  insertEmailDelivery,
} from '@/modules/auth/shared/infrastructure/local-auth-statements';
import {
  type AuthRepositoryClient,
  type AuthSqlClient,
  authQueryRows,
  authTransaction,
  isUniqueViolation,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';

/**
 * One User Account: registration, the login-identity lookup, and the status
 * Bearer authorization reads.
 *
 * Registration writes the account, its Auth Identity, its first Verification
 * Token, and the Email Delivery Request as one transaction. The two statements
 * belonging to the Verification Token and the outbox stay here rather than
 * reaching another adapter, because a second transaction between them would
 * leave an account with no token to verify it.
 */
export class PostgresUserAccountRepository
  implements UserAccountRepositoryPort
{
  constructor(
    private readonly client: AuthRepositoryClient,
    private readonly emailOutbox: EmailOutboxPort,
  ) {}

  async register(
    input: RegisterLocalAccountInput,
  ): Promise<'queued' | 'suppressed'> {
    try {
      return await authTransaction(this.client, async (transaction) => {
        // Lock order: account and password identity, then verification tokens (ADR-0107).
        let userId: string;
        const existing = (
          await authQueryRows(
            transaction,
            LOCK_PASSWORD_IDENTITY_SQL,
            [input.email],
            {
              id: 'pg/text@1',
              canonical_email: 'pg/text@1',
              status: 'pg/text@1',
            },
          )
        )[0];
        const pendingId =
          existing?.['status'] === 'pending_verification' &&
          typeof existing['id'] === 'string'
            ? existing['id']
            : undefined;
        if (existing !== undefined && pendingId === undefined) {
          throw new AuthIdentityConflictError();
        }
        // The mailbox's email allowance is reserved before anything a refused
        // reservation must leave intact: a registration for a pending email
        // keeps that account's credential, username, open verification token
        // and pending-expiry timestamp exactly as they were, because the
        // delivered link is the only way left to verify it (#932). Resend
        // refuses the same reservation before its own token mutation.
        const recipientAllowed =
          input.emailDelivery === undefined ||
          (await this.emailOutbox.reserveAuthenticationEmailRecipient(
            createEmailDeliveryTransaction(transaction),
            { email: input.email, now: input.now },
          ));
        if (!recipientAllowed && pendingId !== undefined) {
          return 'suppressed';
        }
        if (pendingId === undefined) {
          userId = `usr_${ulid()}`;
          await transaction.orm.public.UserAccount.create({
            id: userId,
            username: input.username,
            status: 'pending_verification',
            createdAt: input.now,
            updatedAt: input.now,
          });
          await transaction.orm.public.AuthIdentity.create({
            id: `auth_${ulid()}`,
            userAccountId: userId,
            provider: 'password',
            canonicalEmail: input.email,
            passwordHash: input.passwordHash,
            createdAt: input.now,
            updatedAt: input.now,
          });
        } else {
          // The mailbox's owner registering again takes the pending slot back
          // (ADR-0054): the registrant before them no longer holds the
          // credential.
          userId = pendingId;
          await transaction.orm.public.UserAccount.where({
            id: userId,
          }).updateFirst({ username: input.username, updatedAt: input.now });
          await transaction.orm.public.AuthIdentity.where({
            userAccountId: userId,
            provider: 'password',
          }).updateAll({
            passwordHash: input.passwordHash,
            updatedAt: input.now,
          });
          await transaction.orm.public.EmailVerificationToken.where({
            userAccountId: userId,
            consumedAt: null,
          }).updateAll({
            consumedAt: input.now,
            consumedReason: 'superseded',
          });
        }
        await transaction.orm.public.EmailVerificationToken.create({
          id: input.tokenId,
          userAccountId: userId,
          tokenHash: input.tokenHash,
          expiresAt: input.tokenExpiresAt,
          createdAt: input.now,
          browserBindingHash: input.browserBindingHash ?? null,
          requiresPassword: input.requiresPassword,
        });
        if (input.legalAcceptance !== undefined) {
          for (const [documentKind, documentVersion] of [
            ['terms_of_service', input.legalAcceptance.termsOfServiceVersion],
            ['privacy_policy', input.legalAcceptance.privacyPolicyVersion],
          ] as const) {
            const acceptance: Extract<
              LegalAcceptanceInsert,
              { readonly scope: 'account' }
            > = {
              userAccountId: userId,
              scope: 'account',
              documentKind,
              documentVersion,
              acceptedAt: input.now,
            };
            await insertLegalAcceptance(transaction, {
              id: `lac_${ulid()}`,
              ...acceptance,
            });
          }
        }
        if (recipientAllowed) {
          await insertEmailDelivery(
            transaction,
            this.emailOutbox,
            input.emailDelivery,
            userId,
          );
        }
        return recipientAllowed ? 'queued' : 'suppressed';
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AuthIdentityConflictError();
      }
      throw error;
    }
  }

  async findLoginIdentityByEmail(
    email: string,
  ): Promise<LoginIdentity | undefined> {
    const identity = await this.client.orm.public.AuthIdentity.where({
      provider: 'password',
      canonicalEmail: email,
    })
      .select('canonicalEmail', 'passwordHash')
      .include('userAccount', (userAccount) =>
        userAccount.select('id', 'status'),
      )
      .first();
    if (identity === null) {
      return undefined;
    }
    if (
      identity.userAccount === null ||
      !isAccountStatus(identity.userAccount.status)
    ) {
      throw internalError('local auth identity projection is invalid');
    }
    return {
      userId: identity.userAccount.id,
      email: identity.canonicalEmail,
      passwordHash: identity.passwordHash,
      status: identity.userAccount.status,
    };
  }

  async findLoginIdentityByUserId(
    userId: string,
  ): Promise<LoginIdentity | undefined> {
    const identity = await this.client.orm.public.AuthIdentity.where({
      userAccountId: userId,
      provider: 'password',
    })
      .select('canonicalEmail', 'passwordHash')
      .include('userAccount', (userAccount) => userAccount.select('status'))
      .first();
    if (identity === null) return undefined;
    if (
      identity.userAccount === null ||
      !isAccountStatus(identity.userAccount.status)
    ) {
      throw internalError('local auth identity projection is invalid');
    }
    return {
      userId,
      email: identity.canonicalEmail,
      passwordHash: identity.passwordHash,
      status: identity.userAccount.status,
    };
  }

  async updatePasswordHash(
    input: Parameters<UserAccountRepositoryPort['updatePasswordHash']>[0],
  ): Promise<boolean> {
    const updated = await this.client.orm.public.AuthIdentity.where({
      userAccountId: input.userId,
      provider: 'password',
      passwordHash: input.expectedPasswordHash,
    }).updateAndCount({
      passwordHash: input.passwordHash,
      updatedAt: input.now,
    });
    return updated === 1;
  }

  async findUserAccountStatus(
    userId: string,
  ): Promise<LocalAccountStatus | undefined> {
    const account = await this.client.orm.public.UserAccount.select(
      'status',
    ).first({
      id: userId,
    });
    if (account === null) {
      return undefined;
    }
    if (!isAccountStatus(account.status)) {
      throw internalError('local account status projection is invalid');
    }
    return account.status;
  }

  async findActiveUsername(userId: string): Promise<string | undefined> {
    const account = await this.client.orm.public.UserAccount.where({
      id: userId,
      status: 'active',
    })
      .select('username')
      .first();
    return account === null ? undefined : account.username;
  }

  async legalAcceptanceStatus(
    userId: string,
    current: {
      readonly termsOfService: string;
      readonly privacyPolicy: string;
    },
  ): Promise<{
    readonly accepted: {
      readonly termsOfService: string | null;
      readonly privacyPolicy: string | null;
    };
    readonly requiresAcceptance: boolean;
  }> {
    return this.readLegalAcceptanceStatus(this.client, userId, current);
  }

  private async readLegalAcceptanceStatus(
    client: AuthSqlClient,
    userId: string,
    current: {
      readonly termsOfService: string;
      readonly privacyPolicy: string;
    },
  ): Promise<
    Awaited<ReturnType<UserAccountRepositoryPort['legalAcceptanceStatus']>>
  > {
    const rows = await authQueryRows<{
      terms_version: string | null;
      privacy_version: string | null;
      current_terms: boolean;
      current_privacy: boolean;
    }>(
      client,
      `
      SELECT
        (SELECT document_version FROM legal_acceptances WHERE user_account_id = $1 AND scope = 'account' AND document_kind = 'terms_of_service' ORDER BY accepted_at DESC, id DESC LIMIT 1) AS terms_version,
        (SELECT document_version FROM legal_acceptances WHERE user_account_id = $1 AND scope = 'account' AND document_kind = 'privacy_policy' ORDER BY accepted_at DESC, id DESC LIMIT 1) AS privacy_version,
        EXISTS (SELECT 1 FROM legal_acceptances WHERE user_account_id = $1 AND scope = 'account' AND document_kind = 'terms_of_service' AND document_version = $2) AS current_terms,
        EXISTS (SELECT 1 FROM legal_acceptances WHERE user_account_id = $1 AND scope = 'account' AND document_kind = 'privacy_policy' AND document_version = $3) AS current_privacy`,
      [userId, current.termsOfService, current.privacyPolicy],
      {
        terms_version: { codecId: 'pg/text@1', nullable: true },
        privacy_version: { codecId: 'pg/text@1', nullable: true },
        current_terms: 'pg/bool@1',
        current_privacy: 'pg/bool@1',
      },
    );
    const row = rows[0];
    return {
      accepted: {
        termsOfService: row?.terms_version ?? null,
        privacyPolicy: row?.privacy_version ?? null,
      },
      requiresAcceptance:
        row === undefined || !row.current_terms || !row.current_privacy,
    };
  }

  async recordLegalAcceptances(
    userId: string,
    kinds: readonly {
      readonly documentKind: 'terms_of_service' | 'privacy_policy';
      readonly documentVersion: string;
    }[],
    now: Date,
    current: {
      readonly termsOfService: string;
      readonly privacyPolicy: string;
    },
  ): Promise<
    | { readonly kind: 'account_inactive' }
    | {
        readonly kind: 'recorded';
        readonly status: Awaited<
          ReturnType<UserAccountRepositoryPort['legalAcceptanceStatus']>
        >;
      }
  > {
    return authTransaction(
      this.client,
      async (
        transaction,
      ): Promise<
        | { readonly kind: 'account_inactive' }
        | {
            readonly kind: 'recorded';
            readonly status: Awaited<
              ReturnType<UserAccountRepositoryPort['legalAcceptanceStatus']>
            >;
          }
      > => {
        const account = (
          await authQueryRows(
            transaction,
            `SELECT status FROM user_accounts WHERE id = $1 FOR UPDATE`,
            [userId],
            { status: 'pg/text@1' },
          )
        )[0];
        if (account?.['status'] !== 'active')
          return { kind: 'account_inactive' };
        for (const item of kinds) {
          const existing = await transaction.orm.public.LegalAcceptance.where({
            userAccountId: userId,
            scope: 'account',
            documentKind: item.documentKind,
            documentVersion: item.documentVersion,
          })
            .select('id')
            .first();
          if (existing === null)
            await insertLegalAcceptance(transaction, {
              id: `lac_${ulid()}`,
              userAccountId: userId,
              scope: 'account',
              ...item,
              acceptedAt: now,
            });
        }
        const status = await this.readLegalAcceptanceStatus(
          transaction,
          userId,
          current,
        );
        return { kind: 'recorded', status };
      },
    );
  }
}
