import type { QuotaCounterPort } from '@/modules/metering/quota/application/quota-counter.port';
import { METERING_WRITE_TIMEOUT_MS, MeteringService } from './metering.service';
import type { UndeliveredResponseRecord } from './ports/undelivered-response-repository.port';
import type { UsageRecord } from './ports/usage-repository.port';

import {
  type MeteringCompletion,
  completeRequestMetering,
} from './metering-completion';
import type { MeteringEvidence } from './metering-evidence';

const SUCCESS: MeteringCompletion = {
  requestId: 'req_original',
  outcome: 'success',
  httpStatus: 200,
  totalMs: 120,
};

function evidence(overrides: Partial<MeteringEvidence> = {}): MeteringEvidence {
  return {
    operation: 'writing.task2.grade',
    organizationId: 'org_acme',
    apiKeyId: 'ak_backend',
    environment: 'production',
    actorId: 'student_1',
    quotaTracked: true,
    modelCalled: true,
    settled: false,
    ...overrides,
  };
}

/** The real finalizer over a usage store whose insert can be made to fail. */
function setup() {
  const rows = new Map<string, UsageRecord>();
  const counted = new Set<string>();
  const undelivered: UndeliveredResponseRecord[] = [];
  const store = {
    attempts: 0,
    fail: false,
    delayMs: 0,
    insert: async (record: UsageRecord): Promise<void> => {
      store.attempts += 1;
      if (store.fail) throw new Error('insert failed');
      if (store.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, store.delayMs)); // real-timer-ok: the write bound is wall-clock
      }
      // ON CONFLICT (request_id) DO NOTHING, as the Postgres repository does.
      if (!rows.has(record.requestId)) rows.set(record.requestId, record);
    },
  };
  const quota: Pick<QuotaCounterPort, 'increment' | 'release'> = {
    increment: async ({ requestId }) => {
      if (counted.has(requestId)) return 'already';
      counted.add(requestId);
      return 'counted';
    },
    release: async ({ requestId }) => {
      counted.delete(requestId);
    },
  };
  const finalizer = new MeteringService(
    store,
    undefined,
    quota,
    undefined,
    undefined,
    {
      insert: async (record) => {
        undelivered.push(record);
      },
    },
  );
  return { rows, counted, undelivered, store, finalizer };
}

describe('completeRequestMetering (#945)', () => {
  it('settles the evidence once the usage row landed, and never writes again', async () => {
    const { rows, store, finalizer } = setup();
    const request = evidence();

    await completeRequestMetering(request, finalizer, SUCCESS);
    await completeRequestMetering(request, finalizer, SUCCESS);

    expect(request.settled).toBe(true);
    expect(store.attempts).toBe(1);
    expect(rows.size).toBe(1);
  });

  it('leaves the evidence unsettled when the insert fails, and a retry stores the original once', async () => {
    const { rows, counted, store, finalizer } = setup();
    const request = evidence();

    store.fail = true;
    await completeRequestMetering(request, finalizer, SUCCESS);
    expect(request.settled).toBe(false);
    expect(rows.size).toBe(0);
    expect(counted.size).toBe(0);

    store.fail = false;
    await completeRequestMetering(request, finalizer, SUCCESS);
    await completeRequestMetering(request, finalizer, SUCCESS);

    expect(request.settled).toBe(true);
    expect([...rows.values()]).toMatchObject([
      { requestId: 'req_original', billableRequests: 1 },
    ]);
    expect(counted).toEqual(new Set(['req_original']));
  });

  it('leaves the evidence unsettled when the insert outlives its bound', async () => {
    const { store, finalizer } = setup();
    const request = evidence();

    store.delayMs = METERING_WRITE_TIMEOUT_MS + 50;
    await completeRequestMetering(request, finalizer, SUCCESS);

    expect(request.settled).toBe(false);
  });

  it('retries the first completion, so a later failure cannot replace a charge', async () => {
    const { rows, store, finalizer } = setup();
    const request = evidence();

    store.fail = true;
    await completeRequestMetering(request, finalizer, SUCCESS);
    store.fail = false;
    await completeRequestMetering(request, finalizer, {
      requestId: 'req_original',
      outcome: 'internal_error',
      httpStatus: 500,
      errorCode: 'INTERNAL_ERROR',
      totalMs: 130,
    });

    expect([...rows.values()]).toMatchObject([
      { outcome: 'success', httpStatus: 200, billableRequests: 1 },
    ]);
  });

  it('writes once when two callers complete one request at the same time', async () => {
    const { store, finalizer } = setup();
    const request = evidence();

    await Promise.all([
      completeRequestMetering(request, finalizer, SUCCESS),
      completeRequestMetering(request, finalizer, SUCCESS),
    ]);

    expect(store.attempts).toBe(1);
  });

  it('records an Undelivered response with the write that lands, not the one that failed', async () => {
    const { undelivered, store, finalizer } = setup();
    const request = evidence({ connectionAborted: true });

    store.fail = true;
    await completeRequestMetering(request, finalizer, SUCCESS);
    expect(undelivered).toHaveLength(0);

    store.fail = false;
    await completeRequestMetering(request, finalizer, SUCCESS);
    expect(undelivered).toHaveLength(1);
  });
});
