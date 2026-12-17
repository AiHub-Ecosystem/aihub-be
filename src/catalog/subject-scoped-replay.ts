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
