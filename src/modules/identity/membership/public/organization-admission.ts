/**
 * The membership admission and authorization rules other Identity features
 * apply at their boundaries (#1528). Ownership stays with membership; the
 * facade is the seam cross-feature consumers import instead of membership's
 * private application files.
 */
export {
  forbidden,
  organizationSuspensionClosesSurface,
  requireMembershipOfOpenOrganization,
  requireOrganizationManager,
} from '@/modules/identity/membership/application/organization-membership.authorization';
export {
  ORGANIZATION_API_KEY_ADMISSION,
  ORGANIZATION_READ_ADMISSION,
  admitOrganizationApiKey,
  admitOrganizationRead,
  type OrganizationApiKeySurface,
  type OrganizationReadSurface,
} from '@/modules/identity/membership/application/organization-admission';
export {
  ORGANIZATION_MEMBERSHIP,
  type OrganizationMembershipPort,
} from '@/modules/identity/membership/application/organization-membership.port';
export {
  ORGANIZATION_MANAGER_WRITE_AUTHORITY,
  type OrganizationManagerWriteAuthorityPort,
} from '@/modules/identity/membership/application/organization-manager-write-authority.port';
