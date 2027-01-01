import { isOperationId } from '@/catalog/operations/operation-id';
import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type CallHandler,
  type ExecutionContext,
  Inject,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type Observable, mergeMap } from 'rxjs';

import {
  type SuccessEnvelope,
  buildSuccessEnvelope,
} from '@/common/http/success-envelope';
import { withStageSpan } from '@/common/observability/tracing/with-stage-span';
import { isRequestId } from '@/common/request-context/request-id';
import { completeGradedResponse } from '@/modules/gateway/graded-request/presentation/complete-graded-response';
import { completeGradedPipelineResponse } from '@/modules/gateway/public/graded-pipeline';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
  type MeteringModel,
  type MeteringUsage,
} from '@/modules/metering/public/metering-finalizer';

interface DispatchResultLike {
  readonly operation: string;
  readonly data: unknown;
  readonly downstreamMs: number;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly aiProcessingMs?: number;
  readonly idempotentReplay?: boolean;
}

function isDispatchResult(value: unknown): value is DispatchResultLike {
  if (!isRecord(value)) return false;
  return (
    typeof value['operation'] === 'string' &&
    typeof value['downstreamMs'] === 'number' &&
    'data' in value
  );
}

function correlationId(request: FastifyRequest): string | undefined {
  const header = request.headers['x-correlation-id'];
  return typeof header === 'string' && header.length > 0 ? header : undefined;
}

@Injectable()
export class SuccessEnvelopeInterceptor implements NestInterceptor {
  constructor(
    @Inject(METERING_FINALIZER)
    private readonly metering: MeteringFinalizerPort,
  ) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<SuccessEnvelope<unknown>> {
    const startedAt = performance.now();
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const reply = context.switchToHttp().getResponse<FastifyReply>();

    return next.handle().pipe(
      mergeMap(async (value: unknown) => {
        try {
          if (!isDispatchResult(value)) {
            throw internalError(
              'success response is missing dispatch metadata',
            );
          }

          const { downstreamMs, totalMs } = await withStageSpan(
            'graded.metering',
            {
              'aihub.operation': isOperationId(value.operation)
                ? value.operation
                : 'unknown',
            },
            async () =>
              completeGradedResponse({
                request,
                reply,
                result: value,
                metering: this.metering,
                httpStatus: 200,
                startedAt,
              }),
          );
          const requestId = isRequestId(request.id)
            ? request.id
            : String(request.id);
          const correlation = correlationId(request);

          return buildSuccessEnvelope({
            data: value.data,
            operation: value.operation,
            downstreamMs,
            totalMs,
            requestId,
            ...(correlation === undefined
              ? {}
              : { correlationId: correlation }),
          });
        } finally {
          await completeGradedPipelineResponse(value);
        }
      }),
    );
  }
}
