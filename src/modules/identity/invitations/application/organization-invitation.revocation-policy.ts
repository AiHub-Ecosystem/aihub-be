import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';

/**
 * The one public refusal for a caller who may not close an invitation
 * (ADR-0036 safe policy denial). The use case and the repository both throw
 * it; neither keeps a second literal copy.
 */
export const INVITATION_REVOCATION_FORBIDDEN_MESSAGE =
  'Organization invitation revocation is forbidden';

export interface OrganizationInvitationRevocationPolicyInput {
  readonly actorRole: OrganizationMembershipRole;
  readonly invitedRole: OrganizationMembershipRole;
}

/**
 * Whether the actor may close an invitation that names `invitedRole`. Owners
 * close any invitation, admins only those for a member, members none. The
 * repository evaluates this under its row locks; it does not own the rule.
 */
export function mayRevokeOrganizationInvitation(
  input: OrganizationInvitationRevocationPolicyInput,
): boolean {
  if (input.actorRole === 'owner') return true;
  return input.actorRole === 'admin' && input.invitedRole === 'member';
}
