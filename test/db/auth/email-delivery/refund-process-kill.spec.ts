import type { Pool } from 'pg';

import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres-email-dispatch-store';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';
import {
  AT,
  type CrashBoundary,
  type FixtureOutcome,
  LEASE_END,
  PREVIOUS_AT,
  RETRY_AT,
  killWorker,
  makePoller,
  providerFixture,
  rowOf,
  secrets,
  seed,
  startWorker,
  waitForBarrier,
} from './refund-crash-fixture';

describe('classified email refunds under actual child-process termination (#2343)', () => {
  let pool: Pool;
  let client: PostgresAuthClient;
  let store: PostgresEmailDispatchStore;

  beforeAll(() => {
    pool = createTestPool();
    client = createPostgresAuthClient(testDatabaseUrl());
    store = PostgresEmailDispatchStore.withKeyring(client, secrets);
  });
  beforeEach(async () => resetIdentityTables(pool));
  afterAll(async () => {
    await client.close();
    await pool.end();
  });

  async function budgetUsed(): Promise<number> {
    const result = await pool.query<{ used: number }>(
      'SELECT reserved_sends::int AS used FROM email_daily_send_budgets WHERE id = 1',
    );
    return result.rows[0]?.used ?? 0;
  }

  function replacementAfterLease(url: string) {
    return makePoller({
      client,
      pool,
      store,
      url,
      owner: 'replacement',
      now: () => LEASE_END,
    });
  }

  describe.each<CrashBoundary>([
    'release_failed',
    'commit_unacknowledged',
    'confirmed',
  ])('%s', (boundary) => {
    it.each([0, 2])(
      'restarts with %i previously consumed attempts',
      async (previousAttempts) => {
        const fixture = await providerFixture();
        const id = await seed(pool, previousAttempts);
        const worker = startWorker(id, fixture.url, boundary);
        const refunded = boundary !== 'release_failed';
        try {
          await waitForBarrier(worker, boundary);
          const interrupted = await rowOf(pool, id);
          expect(interrupted).toMatchObject({
            status: 'queued',
            attempts: previousAttempts + (refunded ? 0 : 1),
            last_attempt_at: refunded
              ? previousAttempts === 0
                ? null
                : PREVIOUS_AT
              : AT,
            lease_owner: refunded ? null : 'refund-crash-worker',
            lease_expires_at: refunded ? RETRY_AT : LEASE_END,
            first_provider_handoff_at: AT,
            payload_present: true,
            last_error_code: null,
          });
          expect(fixture.calls).toEqual([{ key: id, outcome: 409 }]);
          expect(await budgetUsed()).toBe(1);
          await killWorker(worker);
          expect(worker.signalCode).toBe('SIGKILL');
          expect(await rowOf(pool, id)).toEqual(interrupted);

          const deadline = refunded ? RETRY_AT : LEASE_END;
          let now = new Date(deadline.getTime() - 1);
          const failures: {
            readonly id: string;
            readonly errorCode: string;
          }[] = [];
          const replacement = makePoller({
            client,
            pool,
            store,
            url: fixture.url,
            owner: 'replacement',
            now: () => now,
            onTerminalFailure: (failure) => failures.push(failure),
          });
          expect(
            (await replacement.runOnce({ requestIds: [id] })).claimed,
          ).toBe(0);
          expect(await rowOf(pool, id)).toEqual(interrupted);
          expect(fixture.calls).toHaveLength(1);
          now = deadline;
          const recovered = await replacement.runOnce({ requestIds: [id] });
          const lostThird = !refunded && previousAttempts === 2;
          expect(recovered).toMatchObject({
            claimed: lostThird ? 0 : 1,
            failed: lostThird ? 1 : 0,
            providerAccepted: lostThird ? 0 : 1,
          });
          expect(await rowOf(pool, id)).toMatchObject({
            status: lostThird ? 'failed' : 'provider_accepted',
            attempts: lostThird ? 3 : previousAttempts + (refunded ? 1 : 2),
            last_attempt_at: lostThird ? AT : deadline,
            lease_owner: null,
            lease_expires_at: null,
            last_error_code: lostThird ? 'outcome_unknown' : null,
            payload_present: false,
            first_provider_handoff_at: AT,
            failure_reported_at: lostThird ? deadline : null,
          });
          expect(failures).toMatchObject(
            lostThird ? [{ id, errorCode: 'outcome_unknown' }] : [],
          );
          expect(fixture.calls).toEqual(
            lostThird
              ? [{ key: id, outcome: 409 }]
              : [
                  { key: id, outcome: 409 },
                  { key: id, outcome: 202 },
                ],
          );
          expect(await budgetUsed()).toBe(lostThird ? 1 : 2);
          const settled = await rowOf(pool, id);
          await replacement.runOnce({ requestIds: [id] });
          expect(await rowOf(pool, id)).toEqual(settled);
        } finally {
          await killWorker(worker);
          await fixture.close();
        }
      },
      90_000,
    );
  });

  it.each<{ boundary: CrashBoundary; outcome: FixtureOutcome }>([
    { boundary: 'response_received', outcome: 409 },
    { boundary: 'circuit_pending', outcome: 409 },
    ...([401, 403, 429, 503, 'transport'] as const).map((outcome) => ({
      boundary: 'release_failed' as const,
      outcome,
    })),
  ])(
    'loses the third refund on $outcome at $boundary',
    async ({ boundary, outcome }) => {
      const fixture = await providerFixture(outcome);
      const id = await seed(pool, 2);
      const worker = startWorker(id, fixture.url, boundary);
      try {
        await waitForBarrier(worker, boundary);
        expect(await rowOf(pool, id)).toMatchObject({
          attempts: 3,
          status: 'queued',
          last_attempt_at: AT,
          lease_owner: 'refund-crash-worker',
          lease_expires_at: LEASE_END,
          first_provider_handoff_at:
            boundary === 'response_received' || outcome === 'transport'
              ? null
              : AT,
        });
        expect(await budgetUsed()).toBe(1);
        await killWorker(worker);
        const replacement = replacementAfterLease(fixture.url);
        expect((await replacement.runOnce()).failed).toBe(1);
        expect(await rowOf(pool, id)).toMatchObject({
          status: 'failed',
          attempts: 3,
          last_error_code: 'outcome_unknown',
        });
        expect(fixture.calls).toEqual([{ key: id, outcome }]);
      } finally {
        await killWorker(worker);
        await fixture.close();
      }
    },
    90_000,
  );
});
