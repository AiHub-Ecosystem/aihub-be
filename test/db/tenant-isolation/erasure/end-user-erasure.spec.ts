import type { Pool } from 'pg';

import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { endUserErasureStepExecutors } from '@/modules/privacy/application/end-user-erasure-step-executors';
import { RunEndUserErasureSweep } from '@/modules/privacy/application/run-end-user-erasure-sweep';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';

import { completedIdempotencyRecord } from '../../../support/privacy/completed-idempotency-record';
import { erasureStepFixture } from '../../../support/privacy/end-user-erasure-step-fixture';
import { createTestPool, testDatabaseUrl } from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

const ORG = 'org_e2e_erasure';
const OTHER_ORG = 'org_e2e_erasure_other';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-a' };
const OTHER_SUBJECT = { organizationId: ORG, endUserId: 'learner-b' };
const SAME_ID_OTHER_ORG = {
  organizationId: OTHER_ORG,
  endUserId: 'learner-a',
};

describe('end-user erasure across Production and Sandbox databases', () => {
  const control: Pool = createTestPool();
  const controlClient = createFixturePrismaClient(testDatabaseUrl());
  const store = new PostgresEndUserErasureRepository(controlClient);
  const idempotency = new PostgresIdempotencyRepository(controlClient);
  const idempotencyErasure = new PostgresIdempotencySubjectErasure(
    controlClient,
  );

  beforeAll(async () => {
    await control.query(
      `TRUNCATE end_user_erasure_steps, end_user_erasure_workflows CASCADE`,
    );
    await control.query(
      `INSERT INTO organizations (id, name, status)
       VALUES ($1, $1, 'active'), ($2, $2, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG, OTHER_ORG],
    );
  });

  afterAll(async () => {
    await controlClient.close();
    await control.end();
  });

  beforeEach(async () => {
    await control.query(
      `TRUNCATE end_user_erasure_steps, end_user_erasure_workflows CASCADE`,
    );
  });

  it('fences only A, converges both environments, and leaves B and another Organization intact', async () => {
    const started = await store.start({
      ...SUBJECT,
      reason: 'e2e-support-reference',
      requestedBy: 'operator',
    });
    await expect(store.isFenced(SUBJECT)).resolves.toBe(true);
    await expect(store.isFenced(OTHER_SUBJECT)).resolves.toBe(false);
    await expect(store.isFenced(SAME_ID_OTHER_ORG)).resolves.toBe(false);

    await completedIdempotencyRecord(idempotency, 'req_a', SUBJECT);
    await completedIdempotencyRecord(idempotency, 'req_b', OTHER_SUBJECT);
    await completedIdempotencyRecord(
      idempotency,
      'req_other_org',
      SAME_ID_OTHER_ORG,
    );
    const steps = endUserErasureStepExecutors(
      erasureStepFixture({
        idempotencyRecords: {
          eraseBatch: async (subject, limit) => ({
            erased: await idempotencyErasure.eraseBatch(subject, limit),
            pending: await idempotencyErasure.countErasable(subject),
          }),
        },
        pendingIdempotency:
          idempotencyErasure.countPending.bind(idempotencyErasure),
        speakingProvider: async () => ({
          kind: 'action_required',
          errorCode: 'not_configured',
        }),
        databaseNow: async () => new Date(Date.now() + 600_000),
      }),
    );
    for (let round = 0; round < 12; round += 1) {
      for (const environment of [
        'sandbox',
        'production',
        'control_plane',
      ] as const) {
        await new RunEndUserErasureSweep(store, steps).run(
          environment,
          'e2e-worker',
          20,
        );
      }
    }
    const status = await store.status(SUBJECT);
    expect(status?.operationId).toBe(started.operationId);
    expect(
      status?.steps.find((step) => step.stepName === 'speaking_grading_jobs')
        ?.status,
    ).toBe('held');
    // markHeldSteps sets held from pending alone, so attempts 0 proves the
    // claim never leased the step before its holder completed.
    expect(
      status?.steps
        .filter(
          (step) =>
            step.environment === 'production' &&
            (step.stepName === 'speaking_grading_jobs' ||
              step.stepName === 'speaking_result_ownership'),
        )
        .map((step) => [step.stepName, step.attempts]),
    ).toEqual([
      ['speaking_grading_jobs', 0],
      ['speaking_result_ownership', 0],
    ]);
    expect(
      status?.steps.find((step) => step.stepName === 'speaking_provider')
        ?.lastErrorCode,
    ).toBe('not_configured');
    expect(status?.status).toBe('action_required');

    const rows = await control.query<{ request_id: string }>(
      `SELECT request_id FROM idempotency_records
       WHERE organization_id = ANY($1) ORDER BY request_id`,
      [[ORG, OTHER_ORG]],
    );
    expect(rows.rows.map((row) => row.request_id)).toEqual([
      'req_b',
      'req_other_org',
    ]);
  });

  it('records an unavailable store as unresolved and reclaims it after the lease expires', async () => {
    const subject = {
      organizationId: 'org_e2e_recovery',
      endUserId: 'learner-recovery',
    };
    const started = await store.start({
      ...subject,
      reason: 'recovery-proof',
      requestedBy: 'operator',
    });
    const unavailable = endUserErasureStepExecutors(
      erasureStepFixture({
        pendingIdempotency: async () => {
          throw databaseUnavailableError();
        },
        databaseNow: async () => new Date(Date.now() + 600_000),
      }),
    );
    await new RunEndUserErasureSweep(store, unavailable).run(
      'production',
      'worker-a',
      20,
    );
    const first = await store.status(subject);
    expect(
      first?.steps.find(
        (step) =>
          step.stepName === 'drain' && step.environment === 'production',
      )?.lastErrorCode,
    ).toBe('database_unavailable');

    await control.query(
      `UPDATE end_user_erasure_steps SET lease_expires_at = now() - interval '1 second'
       WHERE operation_id = $1 AND step_name = 'drain'`,
      [started.operationId],
    );
    const reclaimed = await store.claim('production', 'worker-b', 20);
    expect(reclaimed.map((claim) => claim.stepName)).toContain('drain');
  });

  it('ignores a late worker result after the lease was reclaimed', async () => {
    const subject = {
      organizationId: 'org_e2e_late',
      endUserId: 'learner-late',
    };
    await store.start({
      ...subject,
      reason: 'late-proof',
      requestedBy: 'operator',
    });
    const [stale] = await store.claim('production', 'worker-a', 1);
    if (stale === undefined) throw new Error('expected a claim');
    await control.query(
      `UPDATE end_user_erasure_steps SET lease_expires_at = now() - interval '1 second'
       WHERE operation_id = $1 AND step_name = 'drain'`,
      [stale.operationId],
    );
    const [fresh] = await store.claim('production', 'worker-b', 1);
    if (fresh === undefined) throw new Error('expected a reclaim');
    await expect(
      store.record(stale, { kind: 'completed', evidence: { late: 1 } }),
    ).resolves.toBe(false);
    await expect(
      store.record(fresh, { kind: 'progress', evidence: { current: 1 } }),
    ).resolves.toBe(true);
  });

  it('claims Sandbox usage while practice assignments stay held', async () => {
    const subject = {
      organizationId: 'org_e2e_order',
      endUserId: 'learner-order',
    };
    const started = await store.start({
      ...subject,
      reason: 'order-proof',
      requestedBy: 'operator',
    });
    await control.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE operation_id = $1 AND environment = 'sandbox'
         AND step_name NOT IN ('writing_practice_assignments', 'usage_records')`,
      [started.operationId],
    );
    await control.query(
      `UPDATE end_user_erasure_steps SET status = 'held'
       WHERE operation_id = $1 AND environment = 'sandbox'
         AND step_name = 'writing_practice_assignments'`,
      [started.operationId],
    );
    const claims = await store.claim('sandbox', 'worker-order', 20);
    const stepNames = claims
      .filter((claim) => claim.operationId === started.operationId)
      .map((claim) => claim.stepName);
    expect(stepNames).toEqual(['usage_records']);
  });
});
