/**
 * The organization API-key vocabulary and generation sandbox-trial builds
 * its trial keys from (#1528). Ownership stays with api-keys; this facade
 * is the seam other Identity features import.
 */
export { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
export { hasRequiredOrganizationApiKeyEntitlements } from '@/modules/identity/api-keys/application/organization-api-key-policy';
export {
  SANDBOX_TRIAL_SCOPE,
  type GeneratedApiKey,
} from '@/modules/identity/api-keys/domain/api-key';
