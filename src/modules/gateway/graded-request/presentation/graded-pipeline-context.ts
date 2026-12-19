import type { FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { matchesPathTemplate } from '@/catalog/operations/path-template';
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

export function createGradedPipelineContext<K extends OperationId>(
  request: AuthenticatedRequest,
  reply: FastifyReply,
  operation: K,
  prepareInput: GradedPipelineContext<K>['prepareInput'],
  onDispatchResult?: GradedPipelineContext<K>['onDispatchResult'],
  resultHooksFor?: GradedPipelineContext<K>['resultHooksFor'],
): GradedPipelineContext<K> {
  if (
    !matchesPathTemplate(
      OPERATION_CATALOG[operation].path,
      routeTemplate(request),
    )
  ) {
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
