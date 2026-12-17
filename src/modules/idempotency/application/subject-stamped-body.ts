import { isSubjectScopedReplay } from '@/catalog/subject-scoped-replay';
import { internalError } from '@/common/errors/app-error';
import type { CompletedIdempotencyReplay } from './idempotency-repository.port';

/**
 * The body as persisted for a subject-scoped replay: it names the End-User so
 * subject erasure can find it (docs/privacy/personal-data-inventory.md,
 * #2259). Absence stays absent; anything else must be an object.
 */
export function withSubjectStamp(
  operation: string,
  body: unknown,
  actorId: string,
): unknown {
  if (!isSubjectScopedReplay(operation) || body === undefined) return body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw internalError('Subject-scoped replay body must be an object');
  }
  return { ...body, end_user_id: actorId };
}

/**
 * The body as returned to a caller: the persisted subject stamp is not part
 * of any published response, so every return path drops it.
 */
export function withoutSubjectStamp(operation: string, body: unknown): unknown {
  if (
    !isSubjectScopedReplay(operation) ||
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body)
  ) {
    return body;
  }
  const { end_user_id: _stamp, ...published } = body as Record<string, unknown>;
  return published;
}

/** A completed replay with the subject stamp removed from its stored body. */
export function withoutSubjectStampReplay(
  operation: string,
  completed: CompletedIdempotencyReplay,
): CompletedIdempotencyReplay {
  return {
    ...completed,
    responseBody: withoutSubjectStamp(operation, completed.responseBody),
  };
}
