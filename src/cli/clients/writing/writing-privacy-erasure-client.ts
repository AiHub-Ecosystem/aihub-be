import { eraseProviderSubject } from '@/cli/clients/privacy-provider-erasure';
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
  target: { readonly url: string; readonly token: string | undefined },
  subject: ErasureSubject,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderErasureAnswer> {
  const { organizationId } = subject;
  const original = await eraseProviderSubject(
    target,
    subject,
    organizationId,
    fetchImpl,
  );
  if (original.kind !== 'completed') return original;
  return eraseProviderSubject(
    target,
    subject,
    providerOrganizationId(organizationId),
    fetchImpl,
  );
}
