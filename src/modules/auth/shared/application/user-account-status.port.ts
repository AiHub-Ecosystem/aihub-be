import type { IssuedOpaqueToken } from '@/common/security/opaque-token-issuer';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';

export interface DisableUserAccountInput {
  readonly user: string;
  readonly actorUsername: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

/** The two refusals every account-status act shares. */
export type UserAccountStatusLookupFailure =
  | { readonly kind: 'user_not_found' }
  | { readonly kind: 'actor_invalid' };

/** Restore and verification recovery both refuse any target that is not disabled. */
export interface NotDisabledResult {
  readonly kind: 'not_disabled';
  readonly userId: string;
  readonly username: string;
  readonly status: LocalAccountStatus;
}

export interface RevokedSessionsCount {
  readonly refreshTokens: number;
  readonly webSessions: number;
  readonly verificationTokens: number;
  readonly passwordResetTokens: number;
  readonly verificationSignIns: number;
}

export type DisableUserAccountResult =
  | {
      readonly kind: 'disabled';
      readonly userId: string;
      readonly username: string;
      readonly revokedSessions: RevokedSessionsCount;
    }
  | {
      readonly kind: 'unchanged';
      readonly userId: string;
      readonly username: string;
    }
  | {
      readonly kind: 'account_closed';
      readonly userId: string;
      readonly username: string;
    }
  | UserAccountStatusLookupFailure;

export interface RestoreUserAccountInput {
  readonly user: string;
  readonly actorUsername: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

export type RestoreUserAccountResult =
  | {
      readonly kind: 'restored';
      readonly userId: string;
      readonly username: string;
      readonly verificationSignIns: number;
    }
  | {
      readonly kind: 'unchanged';
      readonly userId: string;
      readonly username: string;
    }
  | NotDisabledResult
  | {
      /** Disabled, but with no Email Verification Proof: status alone is not evidence (ADR-0272). */
      readonly kind: 'unverified';
      readonly userId: string;
      readonly username: string;
    }
  | UserAccountStatusLookupFailure;

export interface ReopenVerificationInput {
  readonly user: string;
  readonly actorUsername: string;
  readonly requestId: string;
  readonly occurredAt: Date;
  /** The replacement Verification Token, minted by the caller; its email is queued in the same transaction. */
  readonly token: IssuedOpaqueToken;
  /** Whether accepting the token needs the registration password (ADR-0123), as the runtime setting says. */
  readonly requiresPassword: boolean;
}

export type ReopenVerificationResult =
  | {
      readonly kind: 'reopened';
      readonly userId: string;
      readonly username: string;
    }
  | {
      readonly kind: 'already_verified';
      readonly userId: string;
      readonly username: string;
    }
  | NotDisabledResult
  | {
      /** The account exists but has no password identity to address an email to. */
      readonly kind: 'identity_missing';
      readonly userId: string;
      readonly username: string;
    }
  | {
      /** The recipient's email budget is exhausted, so no email was queued and nothing changed. */
      readonly kind: 'email_suppressed';
      readonly userId: string;
      readonly username: string;
    }
  | UserAccountStatusLookupFailure;

export interface UnprovenActiveAccount {
  readonly userId: string;
  readonly username: string;
}

export type UnprovenActiveAccountsResult =
  | {
      readonly kind: 'listed';
      readonly accounts: readonly UnprovenActiveAccount[];
    }
  | { readonly kind: 'actor_invalid' };

export interface RevokeAllRefreshSessionsInput {
  readonly actorUsername: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

export type RevokeAllRefreshSessionsResult =
  | {
      readonly kind: 'revoked';
      readonly revokedCount: number;
      readonly webSessionCount: number;
    }
  | { readonly kind: 'actor_invalid' };

export interface InvalidateAllOneTimeTokensInput {
  readonly actorUsername: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

export type InvalidateAllOneTimeTokensResult =
  | {
      readonly kind: 'invalidated';
      readonly passwordResetTokens: number;
      readonly verificationTokens: number;
      readonly invitations: number;
    }
  | { readonly kind: 'actor_invalid' };

export type InvalidateAllInvitations<Transaction> = (
  transaction: Transaction,
  occurredAt: Date,
) => Promise<number>;

export interface UserAccountStatusPort {
  disableUserAccount(
    input: DisableUserAccountInput,
  ): Promise<DisableUserAccountResult>;
  restoreUserAccount(
    input: RestoreUserAccountInput,
  ): Promise<RestoreUserAccountResult>;
  reopenVerification(
    input: ReopenVerificationInput,
    emailOutbox: EmailOutboxPort,
  ): Promise<ReopenVerificationResult>;
  /**
   * Read-only: active accounts that hold no Email Verification Proof, left
   * behind by restores that predate ADR-0272. It changes nothing; each is
   * resolved by recovery or a reviewed operator decision.
   */
  listUnprovenActiveAccounts(input: {
    readonly actorUsername: string;
    readonly limit: number;
  }): Promise<UnprovenActiveAccountsResult>;
  revokeAllRefreshSessions(
    input: RevokeAllRefreshSessionsInput,
  ): Promise<RevokeAllRefreshSessionsResult>;
  invalidateAllOneTimeTokens(
    input: InvalidateAllOneTimeTokensInput,
  ): Promise<InvalidateAllOneTimeTokensResult>;
  close(): Promise<void>;
}
