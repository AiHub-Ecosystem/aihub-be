import { EMAIL_KIND_POLICIES } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import {
  BACKPRESSURE_MAX_RETRY_MS,
  BACKPRESSURE_MIN_RETRY_MS,
  EmailOutboxBackpressureGate,
} from '@/modules/auth/email-delivery/application/outbox/email-outbox-backpressure.gate';
import type { EmailDeliveryBacklogRow } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import {
  PostgresEmailOutboxQueueAge,
  QUEUE_AGE_CACHE_MS,
} from './postgres-email-outbox-queue-age';

const KIND = 'verification_email';
const LIFETIME_MS = EMAIL_KIND_POLICIES[KIND].backpressureLifetimeMs;
// At or past the refusal share; the gate refuses when the age is not below it.
const OVER_THRESHOLD_SECONDS = Math.ceil((LIFETIME_MS * 0.75) / 1000);
const REFUSING: readonly EmailDeliveryBacklogRow[] = [
  { kind: KIND, queued: 3, oldestAgeSeconds: OVER_THRESHOLD_SECONDS },
];
const ADMITTING: readonly EmailDeliveryBacklogRow[] = [
  { kind: KIND, queued: 1, oldestAgeSeconds: 1 },
];
const DRAINED: readonly EmailDeliveryBacklogRow[] = [];

function readerOf(
  results: readonly (readonly EmailDeliveryBacklogRow[] | Error)[],
) {
  let calls = 0;
  const queriedAt: Date[] = [];
  return {
    get calls(): number {
      return calls;
    },
    queriedAt,
    async backlog({
      now,
    }: {
      now: Date;
    }): Promise<readonly EmailDeliveryBacklogRow[]> {
      queriedAt.push(now);
      const next = results[Math.min(calls, results.length - 1)] ?? [];
      calls += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

/** The cache under test and the real admission gate over it, with a steerable clock. */
function clocked(reader: ReturnType<typeof readerOf>, refusals: string[] = []) {
  const clock = {
    now: new Date('2026-10-23T12:00:00.000Z'),
    elapsed: 0,
  };
  const age = new PostgresEmailOutboxQueueAge(
    reader,
    () => clock.now,
    () => clock.elapsed,
  );
  const gate = new EmailOutboxBackpressureGate(
    age,
    (kind) => refusals.push(kind),
    () => 0.5,
  );
  return { clock, age, gate };
}

async function admissionOf(
  gate: EmailOutboxBackpressureGate,
): Promise<'admitted' | number> {
  try {
    await gate.admit(KIND);
    return 'admitted';
  } catch (error) {
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof retryAfterMs !== 'number') throw error;
    return retryAfterMs;
  }
}

describe('PostgresEmailOutboxQueueAge', () => {
  it('reports the oldest age of a kind in seconds, and nothing for a kind with no queued row', async () => {
    const age = new PostgresEmailOutboxQueueAge(readerOf([ADMITTING]));

    await expect(age.oldestQueuedAgeSeconds(KIND)).resolves.toBe(1);
    await expect(
      age.oldestQueuedAgeSeconds('password_reset_email'),
    ).resolves.toBeUndefined();
  });

  it('serves concurrent and nearby requests from one read, then reads again at the elapsed bound', async () => {
    const reader = readerOf([ADMITTING]);
    const { clock, age } = clocked(reader);

    await Promise.all([
      age.oldestQueuedAgeSeconds(KIND),
      age.oldestQueuedAgeSeconds(KIND),
    ]);
    clock.elapsed = QUEUE_AGE_CACHE_MS - 1;
    await age.oldestQueuedAgeSeconds(KIND);
    expect(reader.calls).toBe(1);

    clock.elapsed = QUEUE_AGE_CACHE_MS;
    await age.oldestQueuedAgeSeconds(KIND);
    expect(reader.calls).toBe(2);
  });

  it('does not cache a failed read', async () => {
    const reader = readerOf([new Error('database down'), ADMITTING]);
    const age = new PostgresEmailOutboxQueueAge(reader);

    await expect(age.oldestQueuedAgeSeconds(KIND)).rejects.toThrow(
      'database down',
    );
    await expect(age.oldestQueuedAgeSeconds(KIND)).resolves.toBe(1);
  });

  it('keeps a cached refusal until elapsed time expires even when wall time steps back, then admits on a fresh below-threshold sample', async () => {
    const reader = readerOf([REFUSING, DRAINED]);
    const { clock, gate } = clocked(reader);

    expect(await admissionOf(gate)).not.toBe('admitted');

    // The host clock moves back an hour; wall time must not extend the bound.
    clock.now = new Date(clock.now.getTime() - 3_600_000);
    clock.elapsed = QUEUE_AGE_CACHE_MS - 1;
    expect(await admissionOf(gate)).not.toBe('admitted');
    expect(reader.calls).toBe(1);

    clock.elapsed = QUEUE_AGE_CACHE_MS;
    await expect(admissionOf(gate)).resolves.toBe('admitted');
  });

  it('refuses on a fresh over-threshold observation after a backward step expires the cache', async () => {
    const reader = readerOf([REFUSING, REFUSING]);
    const refusals: string[] = [];
    const { clock, gate } = clocked(reader, refusals);

    expect(await admissionOf(gate)).not.toBe('admitted');
    clock.now = new Date(clock.now.getTime() - 3_600_000);
    clock.elapsed = QUEUE_AGE_CACHE_MS;
    const retryAfterMs = await admissionOf(gate);

    expect(retryAfterMs).toBeGreaterThanOrEqual(
      BACKPRESSURE_MIN_RETRY_MS * 0.8,
    );
    expect(retryAfterMs).toBeLessThanOrEqual(BACKPRESSURE_MAX_RETRY_MS * 1.2);
    expect(refusals).toEqual([KIND, KIND]);
  });

  it('keeps a cached admitting sample across a forward wall step while elapsed time is short', async () => {
    const reader = readerOf([ADMITTING]);
    const { clock, age } = clocked(reader);

    await age.oldestQueuedAgeSeconds(KIND);
    clock.now = new Date(clock.now.getTime() + 3_600_000);
    clock.elapsed = QUEUE_AGE_CACHE_MS - 1;
    await age.oldestQueuedAgeSeconds(KIND);
    expect(reader.calls).toBe(1);
  });

  it('dates the backlog query with wall time while the bound uses elapsed time', async () => {
    const reader = readerOf([ADMITTING]);
    const { clock, age } = clocked(reader);

    await age.oldestQueuedAgeSeconds(KIND);
    clock.now = new Date('2026-10-23T11:00:00.000Z');
    clock.elapsed = QUEUE_AGE_CACHE_MS;
    await age.oldestQueuedAgeSeconds(KIND);

    expect(reader.queriedAt).toEqual([
      new Date('2026-10-23T12:00:00.000Z'),
      new Date('2026-10-23T11:00:00.000Z'),
    ]);
  });

  it('surfaces an expired cache read failure without extending the bound, and the gate stays fail-open', async () => {
    const reader = readerOf([ADMITTING, new Error('database down')]);
    const { clock, age, gate } = clocked(reader);

    await expect(admissionOf(gate)).resolves.toBe('admitted');
    clock.elapsed = QUEUE_AGE_CACHE_MS;
    await expect(admissionOf(gate)).resolves.toBe('admitted');
    // The failed read did not resurrect the old sample: the next call retries.
    await expect(age.oldestQueuedAgeSeconds(KIND)).rejects.toThrow(
      'database down',
    );
    expect(reader.calls).toBe(3);
  });
});
