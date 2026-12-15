import { parseRetryAfter } from '@/common/http/retry-after';
import { isRecord } from '@/common/is-record';
import type { ErasureSubject } from '@/modules/privacy/application/end-user-erasure.port';

export type WritingErasureOutcome =
  | { readonly kind: 'completed'; readonly status: number }
  | {
      readonly kind: 'retry';
      readonly status: number;
      readonly retryAfterMs: number;
    }
  | {
      readonly kind: 'action_required';
      readonly errorCode:
        | 'erasure_disabled'
        | 'unauthorized'
        | 'not_configured'
        | 'unexpected_status';
    };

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
): Promise<WritingErasureOutcome> {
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
    const body: unknown = await response.json().catch(() => undefined);
    const error =
      isRecord(body) && isRecord(body['error']) ? body['error'] : {};
    if (error['code'] === 'erasure_disabled') {
      return { kind: 'action_required', errorCode: 'erasure_disabled' };
    }
    if (error['retryable'] === true) {
      return {
        kind: 'retry',
        status: response.status,
        retryAfterMs:
          parseRetryAfter(
            response.headers.get('Retry-After') ?? undefined,
            new Date(),
          ) ?? DEFAULT_RETRY_AFTER_MS,
      };
    }
  }
  return { kind: 'action_required', errorCode: 'unexpected_status' };
}
