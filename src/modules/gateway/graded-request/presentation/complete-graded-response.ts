import type { FastifyReply, FastifyRequest } from 'fastify';

import { isOperationId } from '@/catalog/operations/operation-id';
import { requestDurationMs } from '@/common/http/hooks/request-timing.hook';
import { isRequestId } from '@/common/request-context/request-id';
import { dispatchResultEvidence } from '@/modules/gateway/graded-request/application/dispatch-result-evidence';
import { completeRequestMetering } from '@/modules/metering/public/metering-completion';
import {
  addMeteringEvidence,
  getMeteringEvidence,
} from '@/modules/metering/public/metering-evidence';
import type {
  MeteringFinalizerPort,
  MeteringModel,
  MeteringUsage,
} from '@/modules/metering/public/metering-finalizer';

export interface GradedResponseResultLike {
  readonly operation: string;
  readonly downstreamMs: number;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly aiProcessingMs?: number;
  readonly idempotentReplay?: boolean;
}

export interface CompleteGradedResponseInput {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly result: GradedResponseResultLike;
  readonly metering: MeteringFinalizerPort;
  readonly httpStatus: number;
  readonly startedAt: number;
}

export async function completeGradedResponse(
  input: CompleteGradedResponseInput,
): Promise<{
  readonly downstreamMs: number;
  readonly totalMs: number;
}> {
  const evidence = dispatchResultEvidence(input.result);
  if (
    getMeteringEvidence(input.request) !== undefined &&
    isOperationId(input.result.operation)
  ) {
    addMeteringEvidence(input.request, evidence);
  }
  if (input.result.idempotentReplay === true) {
    input.reply.header('Idempotent-Replay', 'true');
  }
  const totalMs = requestDurationMs(
    input.request.raw,
    performance.now() - input.startedAt,
  );
  // A request whose id never validated cannot be identified, so there is
  // nothing to write a record against.
  if (isRequestId(input.request.id)) {
    await completeRequestMetering(
      getMeteringEvidence(input.request),
      input.metering,
      {
        requestId: input.request.id,
        outcome: 'success',
        httpStatus: input.httpStatus,
        totalMs,
      },
    );
  }
  return { downstreamMs: evidence.downstreamMs, totalMs };
}
