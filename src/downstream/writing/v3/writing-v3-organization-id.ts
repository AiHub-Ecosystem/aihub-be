import { uuidV5 } from '@/downstream/uuid-v5';

/**
 * AI Writing v3 accepts only a 36-character UUID in `X-AIHUB-Organization-Id`
 * and answers `org_...` with 400 (probed on its Test and Production
 * environments, 2026-11-01; ADR-0143 decision 13). AIHUB therefore sends a
 * UUIDv5 of its Organization ID in this namespace. Never change the namespace:
 * the provider keys each learner's history by the value it receives, so a new
 * namespace starts every learner's `Progress` again.
 */
export const WRITING_V3_ORGANIZATION_NAMESPACE =
  '70a63f65-823c-4ae7-8443-58c2f643a746';

export function providerOrganizationId(organizationId: string): string {
  return uuidV5(organizationId, WRITING_V3_ORGANIZATION_NAMESPACE);
}
