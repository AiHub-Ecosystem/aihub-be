import {
  type ProviderErasureTarget,
  eraseProviderSubject,
} from '@/cli/clients/privacy-erasure-client';
import { providerOrganizationId } from '@/downstream/writing/v3/writing-v3-organization-id';
import type { ProviderErasureAnswer } from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

/**
 * D8: the recorded Writing provider erasure call. `/v2` grades are stored under
 * the UUIDv5 of the Organization ID and everything else under `org_...`
 * (ADR-0143 decision 13), so both are erased (#2707). It never logs or puts a
 * token or provider body into its outcome.
 */
export async function eraseWritingSubject(
  target: ProviderErasureTarget,
  subject: ErasureSubject,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderErasureAnswer> {
  return eraseProviderSubject(
    target,
    subject,
    [subject.organizationId, providerOrganizationId(subject.organizationId)],
    fetchImpl,
  );
}
