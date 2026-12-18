import { parseRetryAfter } from '@/common/http/retry-after';
import type { WritingProviderAnswer } from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

const DEFAULT_RETRY_AFTER_MS = 60_000;
const ERASURE_TIMEOUT_MS = 15_000;

/**
 * D8: the one recorded Writing provider erasure call. It never logs or puts a
 * token or provider body into its outcome.
 */
export async function eraseWritingSubject(
  target: { readonly url: string; readonly token: string | undefined },
  subject: ErasureSubject,
  fetchImpl: typeof fetch = fetch,
): Promise<WritingProviderAnswer> {
  if (
    target.url.trim().length === 0 ||
    target.token === undefined ||
    target.token.trim().length === 0
  ) {
    return { kind: 'action_required', errorCode: 'not_configured' };
  }

  let response: Response;
  try {
    response = await fetchImpl(
      `${target.url.replace(/\/+$/u, '')}/v1/privacy/user-data`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${target.token}`,
          'X-AIHUB-Organization-Id': subject.organizationId,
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
