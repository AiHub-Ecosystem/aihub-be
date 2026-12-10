/**
 * Re-exported here so presentation-layer specs can state the provider
 * Organization id they expect without importing `src/downstream` directly
 * (#1819: presentation specs may not import concrete downstream code).
 */
export { providerOrganizationId } from '@/downstream/writing/v3/writing-v3-organization-id';
