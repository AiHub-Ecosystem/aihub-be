import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import { isOperationId } from '@/catalog/operations/operation-id';
import {
  PUBLIC_ROUTES,
  type PublicRouteDef,
  isPublicRouteId,
} from '@/catalog/public-routes';
import { internalError } from '@/common/errors/app-error';

/**
 * Whether this operation's stored idempotency replay names the End-User for
 * subject erasure (docs/privacy/personal-data-inventory.md, #2259). The
 * catalog owns that knowledge beside each route.
 */
export function isSubjectScopedReplay(operation: string): boolean {
  if (isOperationId(operation)) {
    const def: OperationDef = OPERATION_CATALOG[operation];
    return def.subjectScopedReplay === true;
  }
  if (isPublicRouteId(operation)) {
    const route: PublicRouteDef = PUBLIC_ROUTES[operation];
    return route.subjectScopedReplay === true;
  }
  return false;
}

/**
 * The body as persisted for a subject-scoped replay: it names the End-User so
 * subject erasure can find it. Absence stays absent; anything else must be an
 * object.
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
