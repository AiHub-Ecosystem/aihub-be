/**
 * The audit event vocabulary other Identity features draft against (#1528).
 * The transactional writer itself lives in
 * `identity/shared/infrastructure/organization-audit-event.store.ts`, beside
 * the feature repositories that record through it inside their own
 * transactions; this facade carries only the domain shapes and redaction.
 */
export {
  organizationAuditEvent,
  organizationIdOf,
  redactUnavailableMembershipAuditTarget,
  userAccountIdOf,
  type MembershipMutationAuditDraft,
  type OrganizationAuditDenial,
  type OrganizationAuditDraft,
  type OrganizationAuditStamp,
  type OrganizationAuditWriteActorSource,
} from '@/modules/identity/audit/domain/organization-audit-event';
