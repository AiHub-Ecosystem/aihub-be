import type {
  MeteringFinalizeInput,
  MeteringFinalizerPort,
  MeteringWriteResult,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import {
  type MeteringCompletion,
  type MeteringEvidence,
  attributionFromEvidence,
  telemetryFromEvidence,
} from './metering-evidence';

export type { MeteringCompletion } from './metering-evidence';

/**
 * The single place that can turn evidence into a Metering record.
 *
 * Both callers reach this and neither can bypass it, so two callers can no
 * longer compete for one request: a call that finds a write in flight waits
 * for it, and a call that finds the evidence settled returns without writing
 * (ADR-0061).
 *
 * Settled means the usage row is durable, not that a write was attempted
 * (#945). After a failed or timed-out write the evidence stays unsettled, and
 * the next call writes the first completion again.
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
  if (evidence.completing !== undefined) {
    await evidence.completing;
    return;
  }

  evidence.completion ??= completion;
  evidence.completing = writeCompletion(
    evidence,
    finalizer,
    evidence.completion,
  );
  try {
    await evidence.completing;
  } finally {
    delete evidence.completing;
  }
}

async function writeCompletion(
  evidence: MeteringEvidence,
  finalizer: MeteringFinalizerPort,
  completion: MeteringCompletion,
): Promise<void> {
  evidence.totalMs = completion.totalMs;
  // Claimed before the finalize awaits anything, so an abort hook firing
  // during the write cannot also record the Undelivered response (ADR-0258).
  const claimsUndelivered =
    evidence.connectionAborted === true &&
    evidence.undeliveredRecorded !== true;
  if (claimsUndelivered) {
    evidence.undeliveredRecorded = true;
  }
  const result = await finalizer
    .finalize(record(evidence, completion, claimsUndelivered))
    .catch((): MeteringWriteResult => 'failed');
  evidence.settled = result === 'landed';
  // No row means nothing was billed, so the finalizer recorded no Undelivered
  // response either. The write that lands records it.
  if (result === 'failed' && claimsUndelivered) {
    evidence.undeliveredRecorded = false;
  }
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
  claimsUndelivered: boolean,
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
    ...telemetryFromEvidence(evidence),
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
      : { connectionAbortedBeforeResponse: claimsUndelivered }),
  };
}
