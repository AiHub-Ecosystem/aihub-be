import type { FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { matchesPathTemplate } from '@/catalog/operations/path-template';
import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import { AppError, internalError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import { getRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { markRequestAdmission } from '@/common/http/hooks/request-timing.hook';
import { routeTemplate } from '@/common/http/hooks/request-tracing.hook';
import { getAuthenticatedApiKey } from '@/common/security/authenticated-request';
import { reportStanding } from '@/modules/gateway/admission/presentation/rate-limit-standing';
import type {
  GradedPipelineCompletion,
  GradedPipelineContext,
} from '@/modules/gateway/graded-request/application/graded-pipeline.port';
import type { AuthenticatedRequest } from '@/modules/gateway/shared/presentation/authenticated-request';
import {
  markGradedCompletionSettled,
  markGradedCompletionStarted,
  setGradedRequestDimensions,
} from '@/modules/metering/public/graded-request-timing';
import {
  addMeteringEvidence,
  getMeteringEvidence,
} from '@/modules/metering/public/metering-evidence';

/**
 * One explicit pair: the embed-sessions route may host the practice-session
 * create operation for its new-exercise form (#2595). The pair is read from
 * the catalog, not a new literal, so the two cannot drift.
 */
const GRADED_ROUTE_OPERATION_PAIRS: ReadonlyMap<string, OperationId> = new Map([
  [
    PUBLIC_ROUTES['writing.embedSessions.create'].path,
    'writing.v2.practice-sessions.micro-exercises.create' as const,
  ],
  [
    WRITING_EMBED_SESSION_ROUTES.grades.path,
    'writing.practiceExercises.grades.create' as const,
  ],
]);

export interface GradedPipelineContextOptions {
  readonly idempotencyKey?: string;
}

export function createGradedPipelineContext<K extends OperationId>(
  request: AuthenticatedRequest,
  reply: FastifyReply,
  operation: K,
  prepareInput: GradedPipelineContext<K>['prepareInput'],
  onDispatchResult?: GradedPipelineContext<K>['onDispatchResult'],
  resultHooksFor?: GradedPipelineContext<K>['resultHooksFor'],
  options?: GradedPipelineContextOptions,
): GradedPipelineContext<K> {
  const route = routeTemplate(request);
  const operationPath = OPERATION_CATALOG[operation].path;
  const pathMatches = matchesPathTemplate(operationPath, route);
  const explicitPair = GRADED_ROUTE_OPERATION_PAIRS.get(route) === operation;
  if (!pathMatches && !explicitPair) {
    throw new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Graded admission is not wired for this route',
      retryable: false,
    });
  }
  const evidence = getMeteringEvidence(request);
  if (evidence === undefined || evidence.operation !== operation) {
    throw new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Graded admission is not wired for this route',
      retryable: false,
    });
  }
  const lifecycle = getRequestLifecycle(request.raw);
  if (lifecycle === undefined) {
    throw internalError('request lifecycle state is missing');
  }
  const identity = request.aihubIdentity;
  if (identity === undefined) throw userIdentityRequired();

  return {
    requestId: String(request.id),
    receivedAt: lifecycle.receivedAt,
    signal: lifecycle.signal,
    dispose: lifecycle.dispose,
    operation,
    authenticated: getAuthenticatedApiKey(request),
    identity,
    ...(OPERATION_CATALOG[operation].idempotency !== 'none' &&
    options?.idempotencyKey !== undefined
      ? { idempotencyKey: options.idempotencyKey }
      : OPERATION_CATALOG[operation].idempotency !== 'none' &&
          typeof request.headers['idempotency-key'] === 'string'
        ? { idempotencyKey: request.headers['idempotency-key'] }
        : {}),
    metering: {
      evidence,
      setDimensions: (dimensions) =>
        setGradedRequestDimensions(request, dimensions),
      addEvidence: (evidence) => addMeteringEvidence(request, evidence),
      markCompletionStarted: () => markGradedCompletionStarted(request),
      markCompletionSettled: () => markGradedCompletionSettled(request),
    },
    registerResponseCompletion: (completion: GradedPipelineCompletion) => {
      reply.raw.once('finish', () => {
        void completion().catch(() => undefined);
      });
    },
    onRateLimitStanding: (standing) => reportStanding(reply, standing),
    markAdmission: () => markRequestAdmission(request.raw),
    ...(onDispatchResult === undefined ? {} : { onDispatchResult }),
    ...(resultHooksFor === undefined ? {} : { resultHooksFor }),
    prepareInput,
  };
}
