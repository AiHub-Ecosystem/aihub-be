import type { FastifyInstance } from 'fastify';

import {
  type OperationId,
  operationEntries,
} from '@/catalog/operations/operation-id';
import { retiredRouteNotice } from '@/catalog/route-compatibility';
import { createErrorEnvelope } from '@/common/errors/error-envelope';
import { recordRequestFailure } from '@/common/http/request-failure.recorder';
import { requestPathname } from '@/common/http/request-path';
import { isRequestId } from '@/common/request-context/request-id';
import { markRequestAdmission } from './request-timing.hook';

export type RetiredOperations = ReadonlyMap<
  string,
  { readonly id: OperationId; readonly retiredAt: string }
>;

const RETIRED_OPERATIONS: RetiredOperations = new Map(
  operationEntries().flatMap(([id, operation]) =>
    operation.retiredAt === undefined
      ? []
      : [
          [
            `${operation.method} ${operation.path}`,
            { id, retiredAt: operation.retiredAt },
          ] as const,
        ],
  ),
);

/**
 * Answers `410` for an operation retired ahead of its major (ADR-0292). It runs
 * before the body is read and before authentication, so a retired upload costs
 * nothing and every caller gets the same answer, as under a retired major.
 * Paths match literally: no retired operation has a path parameter.
 */
export function registerRetiredOperationGuard(
  instance: FastifyInstance,
  retiredOperations: RetiredOperations = RETIRED_OPERATIONS,
): void {
  instance.addHook('onRequest', (request, reply, done) => {
    const retired = retiredOperations.get(
      `${request.method} ${requestPathname(request)}`,
    );
    if (retired === undefined) {
      done();
      return;
    }
    const notice = retiredRouteNotice(retired.id);
    markRequestAdmission(request.raw);
    // This reply never reaches the exception filter, so the refusal records
    // its own public error code for the Request Completion Event.
    recordRequestFailure(request, 'API_VERSION_RETIRED');
    // The security-headers hook keeps a Sunset that is already set; otherwise
    // it would publish the major's later date.
    reply.header('Sunset', new Date(retired.retiredAt).toUTCString());
    if (notice.link !== undefined) reply.header('Link', notice.link);
    reply.code(410).send(
      createErrorEnvelope({
        code: 'API_VERSION_RETIRED',
        message: notice.message,
        requestId: isRequestId(request.id) ? request.id : 'unknown',
        retryable: false,
        details: notice.details,
      }),
    );
  });
}
