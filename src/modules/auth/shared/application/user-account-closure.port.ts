import type { RevokedSessionsCount } from './user-account-status.port';

/** Why an account was closed; the channel is the actor source (ADR-0210). */
export type UserAccountClosureReason = 'subject_request' | 'operator_decision';

export interface CloseUserAccountInput {
  readonly user: string;
  readonly actorUsername: string;
  readonly reason: UserAccountClosureReason;
  readonly requestId: string;
  readonly occurredAt: Date;
  /** Runs the whole closure, reports it, and rolls it back. */
  readonly dryRun: boolean;
}

/*
 * The membership release below mirrors Identity's
 * `account-closure-memberships.ts` on purpose: Auth imports nothing from
 * Identity (ADR-0210), and the CLI composition root that binds one to the
 * other type-checks that the two shapes still agree.
 */

export interface SoleOwnedOrganization {
  readonly id: string;
  readonly name: string;
}

export interface ReleaseClosingAccountMembershipsInput {
  readonly userAccountId: string;
  readonly actorUserAccountId: string;
  readonly actorSource: 'authenticated_user' | 'self_declared_operator';
  readonly requestId: string;
  readonly occurredAt: Date;
}

/** What releasing the closing account's memberships reported (ADR-0210). */
export type ClosingAccountMembershipRelease =
  | { readonly kind: 'released'; readonly disabledMemberships: number }
  | {
      readonly kind: 'sole_owner';
      readonly organizations: readonly SoleOwnedOrganization[];
    };

/**
 * Identity's membership release, run inside the closure transaction Auth
 * opened. `Transaction` is the adapter's transaction client.
 */
export type ReleaseClosingAccountMemberships<Transaction> = (
  transaction: Transaction,
  input: ReleaseClosingAccountMembershipsInput,
) => Promise<ClosingAccountMembershipRelease>;

interface ClosedAccount {
  readonly userId: string;
  readonly username: string;
  readonly revokedSessions: RevokedSessionsCount;
  readonly disabledMemberships: number;
}

export type CloseUserAccountResult =
  | ({ readonly kind: 'closed' } & ClosedAccount)
  | ({ readonly kind: 'would_close' } & ClosedAccount)
  | {
      readonly kind: 'unchanged';
      readonly userId: string;
      readonly username: string;
    }
  | {
      readonly kind: 'sole_owner';
      readonly userId: string;
      readonly username: string;
      readonly organizations: readonly SoleOwnedOrganization[];
    }
  | { readonly kind: 'actor_is_target' }
  | { readonly kind: 'user_not_found' }
  | { readonly kind: 'actor_invalid' };

export interface UserAccountClosurePort {
  closeUserAccount(
    input: CloseUserAccountInput,
  ): Promise<CloseUserAccountResult>;
  close(): Promise<void>;
}
