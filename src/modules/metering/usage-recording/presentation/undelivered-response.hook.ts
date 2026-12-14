import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  type MeteringEvidence,
  getMeteringEvidence,
} from '@/modules/metering/usage-recording/application/metering-evidence';
import type { UndeliveredResponseRecord } from '@/modules/metering/usage-recording/application/ports/undelivered-response-repository.port';

export type RecordUndeliveredResponse = (
  input: UndeliveredResponseRecord,
) => Promise<void>;

function billedEvidence(request: FastifyRequest): MeteringEvidence | undefined {
  const evidence = getMeteringEvidence(request);
  return evidence?.billed === true ? evidence : undefined;
}

/**
 * Marks the connection closed on the evidence, then records the Undelivered
 * response when the request is already billed (ADR-0258). Before billing the
 * mark alone is enough: the finalize that follows reads it and records
 * beside its own billable record. Never throws into the request lifecycle.
 */
async function noteConnectionClosed(
  request: FastifyRequest,
  recordUndelivered: RecordUndeliveredResponse | undefined,
): Promise<void> {
  const evidence = getMeteringEvidence(request);
  if (evidence === undefined) {
    return;
  }
  evidence.connectionAborted = true;

  const billed = billedEvidence(request);
  if (
    billed === undefined ||
    billed.undeliveredRecorded === true ||
    recordUndelivered === undefined
  ) {
    return;
  }
  billed.undeliveredRecorded = true;
  try {
    await recordUndelivered({
      requestId: String(request.id),
      organizationId: billed.organizationId,
      operation: billed.operation,
    });
  } catch {
    // The recorder counts its own failures; a hook must never lose the abort.
  }
}

/**
 * The two observable closings of an Undelivered response: Fastify's
 * `onRequestAbort`, and the reply socket closing while `writableFinished`
 * is false. Both funnel into one marking path, and the evidence flag keeps
 * them — and the finalize-time trigger — from recording twice.
 */
export function registerUndeliveredResponseHooks(
  instance: FastifyInstance,
  recordUndelivered?: RecordUndeliveredResponse,
): void {
  instance.addHook('onRequest', (request, reply, done) => {
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) {
        void noteConnectionClosed(request, recordUndelivered);
      }
    });
    done();
  });

  instance.addHook('onRequestAbort', (request, done) => {
    void noteConnectionClosed(request, recordUndelivered).finally(done);
  });
}
