import {
  type ProviderErasureTarget,
  eraseProviderSubject,
} from '@/cli/clients/privacy-erasure-client';
import { speakingSandboxOrganizationId } from '@/downstream/speaking/speaking-identity-headers';
import type { ProviderErasureAnswer } from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

/**
 * Speaking provider erasure call (#2781). Production stores data under the
 * original `org_...` value and Sandbox under the UUIDv5 from
 * `speakingSandboxOrganizationId` (ADR-0140 decision 2), so both are erased
 * in order. It never logs or puts a token or provider body into its outcome.
 */
export async function eraseSpeakingSubject(
  target: ProviderErasureTarget,
  subject: ErasureSubject,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderErasureAnswer> {
  return eraseProviderSubject(
    target,
    subject,
    [
      subject.organizationId,
      speakingSandboxOrganizationId(subject.organizationId),
    ],
    fetchImpl,
  );
}
