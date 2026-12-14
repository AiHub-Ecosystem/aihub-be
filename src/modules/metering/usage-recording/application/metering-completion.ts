import type {
  MeteringFinalizeInput,
  MeteringFinalizerPort,
  MeteringOutcome,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import {
  type MeteringEvidence,
  attributionFromEvidence,
} from './metering-evidence';

export interface MeteringCompletion {
  readonly requestId: string;
  readonly outcome: MeteringOutcome;
  readonly httpStatus: number;
  readonly errorCode?: string;
  readonly totalMs: number;
}

/**
 * The single place that can turn evidence into a Metering record.
 *
 * Both callers reach this and neither can bypass it, so two callers can no
 * longer compete for one request: the second call finds the evidence settled
 * and returns without writing (ADR-0061).
 *
 * A request that never authenticated carries no evidence, and so has no
 * Metering record. That is a business decision from the durable metering
 * boundary, not a side effect of validation, so it is stated here rather than
 * discovered by a shape check happening to fail.
 *
 * The record's required shape is already satisfied by the type that opened the
 * evidence, so nothing is checked here beyond the fact of arrival.
 */
export async function completeRequestMetering(
  evidence: MeteringEvidence | undefined,
  finalizer: MeteringFinalizerPort,
  completion: MeteringCompletion,
): Promise<void> {
  if (evidence === undefined || evidence.settled) {
    return;
  }

  evidence.settled = true;
  evidence.totalMs = completion.totalMs;
  // Claimed before the finalize awaits anything, so an abort hook firing
  // during the write cannot also record the Undelivered response (ADR-0258).
  if (evidence.connectionAborted === true) {
    evidence.undeliveredRecorded = true;
  }
  await finalizer.finalize(record(evidence, completion)).catch(() => undefined);
  // An abort that landed during the write itself: the finalize-time trigger
  // saw no flag yet, so record now that billing is stamped post-write. The
  // background-completion paths never pass through here with a live reply.
  if (
    evidence.connectionAborted === true &&
    evidence.billed === true &&
    evidence.undeliveredRecorded !== true
  ) {
    evidence.undeliveredRecorded = true;
    await finalizer
      .recordUndeliveredResponse({
        requestId: completion.requestId,
        organizationId: evidence.organizationId,
        operation: evidence.operation,
      })
      .catch(() => undefined);
  }
}

function record(
  evidence: MeteringEvidence,
  completion: MeteringCompletion,
): MeteringFinalizeInput {
  return {
    requestId: completion.requestId,
    ...attributionFromEvidence(evidence),
    outcome: completion.outcome,
    httpStatus: completion.httpStatus,
    totalMs: completion.totalMs,
    ...(completion.errorCode === undefined
      ? {}
      : { errorCode: completion.errorCode }),
    ...(evidence.usage === undefined ? {} : { usage: evidence.usage }),
    ...(evidence.models === undefined ? {} : { models: evidence.models }),
    ...(evidence.downstreamMs === undefined
      ? {}
      : { downstreamMs: evidence.downstreamMs }),
    ...(evidence.aiProcessingMs === undefined
      ? {}
      : { aiProcessingMs: evidence.aiProcessingMs }),
    ...(evidence.idempotentReplay === undefined
      ? {}
      : { idempotentReplay: evidence.idempotentReplay }),
    ...(evidence.modelCalled === undefined
      ? {}
      : { modelCalled: evidence.modelCalled }),
    ...(evidence.quotaUnverified === undefined
      ? {}
      : { quotaUnverified: evidence.quotaUnverified }),
    // The status the record was written with, handed back to the evidence so a
    // later reader reports the persisted truth rather than recomputing one.
    onStatusWritten: (status) => {
      evidence.meteringStatus = status;
    },
    onBillableWritten: (billable) => {
      evidence.billed = billable;
    },
    ...(evidence.connectionAborted === undefined
      ? {}
      : { connectionAbortedBeforeResponse: evidence.connectionAborted }),
  };
}
