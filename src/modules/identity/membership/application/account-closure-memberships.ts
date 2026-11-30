import type { OrganizationMembershipRole } from './organization-membership.port';

/**
 * Account closure releases every active membership of the closing User
 * Account in the closure's own transaction (ADR-0209, ADR-0210), so the
 * Organization owner count never includes a closed account.
 *
 * Auth's `user-account-closure.port.ts` mirrors the input and result shapes
 * on purpose: Auth imports nothing from Identity, and the CLI composition
 * root that binds the two type-checks that they still agree.
 */
export interface ClosingAccountMembership {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly role: OrganizationMembershipRole;
  /** Active `owner` memberships of other accounts, counted under the lock. */
  readonly otherActiveOwners: number;
}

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

export type ReleaseClosingAccountMembershipsResult =
  | { readonly kind: 'released'; readonly disabledMemberships: number }
  | {
      readonly kind: 'sole_owner';
      readonly organizations: readonly SoleOwnedOrganization[];
    };

/**
 * Closure refuses while the account is the only active owner of an
 * Organization, suspended or not (ADR-0209 decision 4): ownership is
 * transferred first. Another owner counts whatever that account's status.
 */
export function soleOwnedOrganizations(
  memberships: readonly ClosingAccountMembership[],
): SoleOwnedOrganization[] {
  return memberships
    .filter(
      (membership) =>
        membership.role === 'owner' && membership.otherActiveOwners === 0,
    )
    .map((membership) => ({
      id: membership.organizationId,
      name: membership.organizationName,
    }));
}
