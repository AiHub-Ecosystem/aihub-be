import type {
  MembershipMutationAuditDraft,
  OrganizationAuditDenial,
} from '@/modules/identity/audit/public/organization-audit-event';
import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';

import type { MutationMembershipRow } from './postgres-organization-membership-mutation-mapping';

export function roleChangedAuditDraft(
  target: MutationMembershipRow,
  toRole: OrganizationMembershipRole,
  denial?: OrganizationAuditDenial,
): MembershipMutationAuditDraft {
  const refused = denial === undefined ? {} : { denial };
  return {
    action: 'membership.role_changed',
    targetUserAccountId: target.userId,
    username: target.username,
    fromRole: target.role,
    toRole,
    ...refused,
  };
}

export function membershipDisabledAuditDraft(
  target: MutationMembershipRow,
  denial?: OrganizationAuditDenial,
): MembershipMutationAuditDraft {
  const refused = denial === undefined ? {} : { denial };
  return {
    action: 'membership.disabled',
    targetUserAccountId: target.userId,
    username: target.username,
    role: target.role,
    ...refused,
  };
}

export function ownerTransferredAuditDraft(
  target: MutationMembershipRow,
  denial?: OrganizationAuditDenial,
): MembershipMutationAuditDraft {
  const refused = denial === undefined ? {} : { denial };
  return {
    action: 'membership.owner_transferred',
    targetUserAccountId: target.userId,
    username: target.username,
    fromRole: target.role,
    ...refused,
  };
}
