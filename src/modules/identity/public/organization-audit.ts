/**
 * The audit recorder other modules record through inside their own
 * transactions (#2412). The port is the seam; Identity binds the Postgres
 * implementation in its module.
 */
export {
  ORGANIZATION_AUDIT_RECORDER,
  type OrganizationAuditRecorderPort,
  type OrganizationAuditStampInput,
} from '@/modules/identity/shared/application/organization-audit-recorder.port';
