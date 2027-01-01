import { parseRetryAfter } from '@/common/http/retry-after';
import type { ProviderErasureAnswer } from '@/modules/privacy/public/end-user-erasure';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

const DEFAULT_RETRY_AFTER_MS = 60_000;
const ERASURE_TIMEOUT_MS = 15_000;

export async function eraseProviderSubject(
  target: { readonly url: string; readonly token: string | undefined },
  subject: ErasureSubject,
  organizationId: string = subject.organizationId,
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

  let response: Response;
  try {
    response = await fetchImpl(
      `${url.replace(/\/+$/u, '')}/v1/privacy/user-data`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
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
    // Without Retry-After, Speaking's 503 means erasure is disabled.
    const retryAfter = response.headers.get('Retry-After');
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
