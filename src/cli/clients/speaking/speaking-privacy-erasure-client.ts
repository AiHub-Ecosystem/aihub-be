import { eraseProviderSubject } from '@/cli/clients/privacy-provider-erasure';
import type { ProviderErasureAnswer } from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

/** Calls the idempotent Speaking erasure endpoint without retaining its body. */
export async function eraseSpeakingSubject(
  target: { readonly url: string; readonly token: string | undefined },
  subject: ErasureSubject,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderErasureAnswer> {
  return eraseProviderSubject(
    target,
    subject,
    subject.organizationId,
    fetchImpl,
  );
}
