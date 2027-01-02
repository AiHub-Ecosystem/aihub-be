import { parseRetryAfter } from '@/common/http/retry-after';
import type { ProviderErasureAnswer } from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

const DEFAULT_RETRY_AFTER_MS = 60_000;
const ERASURE_TIMEOUT_MS = 15_000;

export interface ProviderErasureTarget {
  readonly url: string;
  readonly token: string | undefined;
}

async function eraseProviderOrganization(
  target: { readonly url: string; readonly token: string },
  subject: ErasureSubject,
  organizationId: string,
  fetchImpl: typeof fetch,
): Promise<ProviderErasureAnswer> {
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
    // ADR-0254 decision 25 and #2781: a 503 with no Retry-After means the
    // provider has no erasure token configured, so it needs a human. The body
    // is never read.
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
 * Calls `DELETE /v1/privacy/user-data` once per Organization value in order,
 * stopping at the first answer that is not `completed`. Never logs or puts a
 * token, identifier, or provider body into its outcome.
 */
export async function eraseProviderSubject(
  target: ProviderErasureTarget,
  subject: ErasureSubject,
  organizationIds: readonly [string, ...string[]],
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderErasureAnswer> {
  const { url, token } = target;
  if (
    url.trim().length === 0 ||
    token === undefined ||
    token.trim().length === 0
  ) {
    return { kind: 'action_required', errorCode: 'not_configured' };
  }

  const [firstOrganizationId, ...restOrganizationIds] = organizationIds;
  let answer = await eraseProviderOrganization(
    { url, token },
    subject,
    firstOrganizationId,
    fetchImpl,
  );
  if (answer.kind !== 'completed') return answer;
  for (const organizationId of restOrganizationIds) {
    answer = await eraseProviderOrganization(
      { url, token },
      subject,
      organizationId,
      fetchImpl,
    );
    if (answer.kind !== 'completed') return answer;
  }
  return answer;
}
