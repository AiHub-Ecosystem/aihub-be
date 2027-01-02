import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { publicApiMajorOf } from '@/catalog/majors/public-api-major';
import {
  isMeteredGetOperation,
  meteredGetPaths,
} from '@/catalog/operations/operation-catalog';
import { operationEntries } from '@/catalog/operations/operation-id';
import { matchesPathTemplate } from '@/catalog/operations/path-template';
import { publicRouteEntries } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import { routeTemplate } from '@/common/http/hooks/request-tracing.hook';
import type {
  PublicApiCallerKind,
  PublicApiMajorUsageSample,
} from '@/modules/metering/public-api-usage/application/public-api-major-usage';
import { getMeteringEvidence } from '@/modules/metering/usage-recording/application/metering-evidence';
import { requestOutcome } from '@/modules/metering/usage-recording/application/request-outcome';

/**
 * How each route authenticates its caller, keyed by method and route template.
 * Every AI dispatch operation takes an Organization API key.
 */
const CALLER_KINDS = new Map<string, PublicApiCallerKind>([
  ...publicRouteEntries().flatMap(([routeId, route]) =>
    compatibleRoutePaths(routeId).map(
      (path) => [`${route.method} ${path}`, route.callerAuth] as const,
    ),
  ),
  ...operationEntries().map(
    ([, operation]) =>
      [`${operation.method} ${operation.path}`, 'api-key'] as const,
  ),
]);

const METERED_GET_OPERATION_PATHS = meteredGetPaths();

function isMeteredGetTemplate(template: string): boolean {
  return (
    METERED_GET_OPERATION_PATHS.has(template) ||
    operationEntries().some(
      ([, operation]) =>
        isMeteredGetOperation(operation) &&
        matchesPathTemplate(operation.path, template),
    )
  );
}

function callerKindOf(method: string, template: string): PublicApiCallerKind {
  if (method === 'HEAD' && isMeteredGetTemplate(template)) return 'undeclared';
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const exact = CALLER_KINDS.get(`${routeMethod} ${template}`);
  if (exact !== undefined) return exact;
  return operationEntries().some(
    ([, operation]) =>
      operation.method === routeMethod &&
      matchesPathTemplate(operation.path, template),
  )
    ? 'api-key'
    : 'undeclared';
}

/**
 * One sample per response to a matched `/vN/...` route (ADR-0127), taken from
 * `onResponse` like the completion log so every reply is seen, refusals
 * included. The major comes from the route template, never the raw URL, so a
 * probe, `/docs`, an unmatched path, or a caller-chosen value cannot create a
 * sample. Only the Organization an authenticated request already carries is
 * recorded.
 */
export function recordPublicApiMajorUsage(
  request: FastifyRequest,
  reply: FastifyReply,
  record: (sample: PublicApiMajorUsageSample) => void,
): void {
  const template = routeTemplate(request);
  const major = publicApiMajorOf(template);
  if (major !== undefined) {
    const organizationId =
      getMeteringEvidence(request)?.organizationId ??
      request.aihubAuth?.organizationId;
    record({
      major,
      ...(organizationId === undefined ? {} : { organizationId }),
      callerKind: callerKindOf(request.method, template),
      failed:
        requestOutcome(
          reply.statusCode,
          request.aihubFailureCode,
          request.aihubLocalRefusal,
        ) !== 'success',
      at: new Date(),
    });
  }
}

export function registerPublicApiMajorUsage(
  instance: FastifyInstance,
  record: (sample: PublicApiMajorUsageSample) => void,
): void {
  instance.addHook('onResponse', (request, reply, done) => {
    recordPublicApiMajorUsage(request, reply, record);
    done();
  });
}
