import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';

export interface DisableUserAccountInput {
  readonly user: string;
  readonly actorUsername: string;
  readonly requestId: string;
  readonly occurredAt: Date;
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
  | { readonly kind: 'user_not_found' }
  | { readonly kind: 'actor_invalid' };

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
  | {
      readonly kind: 'not_disabled';
      readonly userId: string;
      readonly username: string;
      readonly status: LocalAccountStatus;
    }
  | { readonly kind: 'user_not_found' }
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

export interface UserAccountStatusPort {
  disableUserAccount(
    input: DisableUserAccountInput,
  ): Promise<DisableUserAccountResult>;
  restoreUserAccount(
    input: RestoreUserAccountInput,
  ): Promise<RestoreUserAccountResult>;
  revokeAllRefreshSessions(
    input: RevokeAllRefreshSessionsInput,
  ): Promise<RevokeAllRefreshSessionsResult>;
  invalidateAllOneTimeTokens(
    input: InvalidateAllOneTimeTokensInput,
  ): Promise<InvalidateAllOneTimeTokensResult>;
  close(): Promise<void>;
}
