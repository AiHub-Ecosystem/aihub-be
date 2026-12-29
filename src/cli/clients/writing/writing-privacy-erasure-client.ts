import { parseRetryAfter } from '@/common/http/retry-after';
import { providerOrganizationId } from '@/downstream/writing/v3/writing-v3-organization-id';
import type { WritingProviderAnswer } from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

const DEFAULT_RETRY_AFTER_MS = 60_000;
const ERASURE_TIMEOUT_MS = 15_000;

async function eraseWritingOrganization(
  target: { readonly url: string; readonly token: string },
  subject: ErasureSubject,
  organizationId: string,
  fetchImpl: typeof fetch,
): Promise<WritingProviderAnswer> {
  let response: Response;
  try {
    response = await fetchImpl(
      `${target.url.replace(/\/+$/u, '')}/v1/privacy/user-data`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${target.token}`,
          'X-AIHUB-Organization-Id': organizationId,
          'X-AIHUB-User-Id': subject.endUserId,
        },
        signal: AbortSignal.timeout(ERASURE_TIMEOUT_MS),
      },
    );
  } catch {
    return { kind: 'retry', status: 0, retryAfterMs: DEFAULT_RETRY_AFTER_MS };
  }

  if (response.status >= 200 && response.status < 300) {
    return { kind: 'completed', status: response.status };
  }
  if (response.status === 401) {
    return { kind: 'action_required', errorCode: 'unauthorized' };
  }
  if (response.status === 503) {
    // ADR-0254 decision 25: a 503 with no Retry-After is the non-retryable
    // erasure_disabled answer, so it needs a human. The body is never read.
    const retryAfter = response.headers.get('Retry-After');
    // A present but unparseable header still means the provider is retrying.
    return retryAfter === null
      ? { kind: 'action_required', errorCode: 'provider_disabled' }
      : {
          kind: 'retry',
          status: response.status,
          retryAfterMs:
            parseRetryAfter(retryAfter, new Date()) ?? DEFAULT_RETRY_AFTER_MS,
        };
  }
  return { kind: 'action_required', errorCode: 'unexpected_status' };
}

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
): Promise<WritingProviderAnswer> {
  const { url, token } = target;
  if (
    url.trim().length === 0 ||
    token === undefined ||
    token.trim().length === 0
  ) {
    return { kind: 'action_required', errorCode: 'not_configured' };
  }

  const { organizationId } = subject;
  const original = await eraseWritingOrganization(
    { url, token },
    subject,
    organizationId,
    fetchImpl,
  );
  if (original.kind !== 'completed') return original;
  return eraseWritingOrganization(
    { url, token },
    subject,
    providerOrganizationId(organizationId),
    fetchImpl,
  );
}
