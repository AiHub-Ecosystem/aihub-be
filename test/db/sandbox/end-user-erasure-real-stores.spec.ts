import type { Pool } from 'pg';

import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import {
  countedErasureStep,
  endUserErasureStepExecutors,
  reportedErasureStep,
} from '@/modules/privacy/application/end-user-erasure-step-executors';
import { RunEndUserErasureSweep } from '@/modules/privacy/application/run-end-user-erasure-sweep';
import type { ErasureEnvironment } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';

import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';
import { completedIdempotencyRecord } from '../../support/privacy/completed-idempotency-record';
import { erasureStepFixture } from '../../support/privacy/end-user-erasure-step-fixture';
import {
  createSandboxTestPool,
  createTestPool,
  sandboxTestDatabaseUrl,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { ChartBucket } from '../writing/support/chart-bucket';

// #2259: drives the real sweep over the real idempotency and workflow stores
// for both tiers, with only the subject stores faked per step.

const ORG = 'org_real_store_erasure';
const OTHER_ORG = 'org_real_store_erasure_other';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-real' };
const OTHER_USER = { organizationId: ORG, endUserId: 'learner-real-other' };
const SAME_ID_OTHER_ORG = {
  organizationId: OTHER_ORG,
  endUserId: 'learner-real',
};
const OTHER_USER_SAME_ORG = {
  organizationId: ORG,
  endUserId: 'learner-real-other',
};

describe('end-user erasure sweep with real stores', () => {
  const pool: Pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  // The Sandbox tier sees only the Sandbox runtime database (ADR-0244).
  const sandboxPool: Pool = createSandboxTestPool();
  const sandboxClient = createFixturePrismaClient(sandboxTestDatabaseUrl());
  const store = new PostgresEndUserErasureRepository(client);
  const idempotency = new PostgresIdempotencyRepository(client);
  const idempotencyErasure = new PostgresIdempotencySubjectErasure(client);

  beforeAll(async () => {
    await sandboxPool.query(
      `INSERT INTO organizations (id, name, status)
       VALUES ($1, $1, 'active'), ($2, $2, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG, OTHER_ORG],
    );
    await pool.query(
      `INSERT INTO organizations (id, name, status)
       VALUES ($1, $1, 'active'), ($2, $2, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG, OTHER_ORG],
    );
  });

  beforeEach(async () => {
    await pool.query(
      `DELETE FROM end_user_erasure_steps
       WHERE operation_id IN (
         SELECT operation_id FROM end_user_erasure_workflows
         WHERE organization_id = ANY($1)
       )`,
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM end_user_erasure_workflows WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM idempotency_records WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
  });

  afterAll(async () => {
    await client.close();
    await sandboxClient.close();
    await pool.end();
    await sandboxPool.end();
  });

  afterEach(async () => {
    for (const target of [pool, sandboxPool]) {
      await target.query(
        `DELETE FROM usage_records WHERE organization_id = ANY($1)`,
        [[ORG, OTHER_ORG]],
      );
    }
  });

  function stepsFor(
    environment: ErasureEnvironment,
    overrides: Parameters<typeof erasureStepFixture>[0] = {},
  ) {
    const runtime = environment === 'sandbox' ? sandboxClient : client;
    return endUserErasureStepExecutors(
      erasureStepFixture({
        idempotencyRecords: countedErasureStep(
          async (subject, limit) =>
            await new PostgresIdempotencySubjectErasure(runtime).eraseBatch(
              subject,
              limit,
            ),
        ),
        pendingIdempotency: (subject) =>
          new PostgresIdempotencySubjectErasure(runtime).countPending(subject),
        writingPracticeAssignments: countedErasureStep(
          async (subject, limit) =>
            await new PostgresWritingPracticeRouting(
              runtime,
            ).eraseSubjectAssignments(subject, limit),
        ),
        practiceUpstreams: async (key) =>
          await new PostgresWritingPracticeRouting(
            runtime,
          ).listSubjectUpstreams(key),
        writingChartUploads: reportedErasureStep(
          async (subject, limit) =>
            await new EraseWritingChartUploads(
              new PostgresWritingChartUploadRepository(runtime),
              new ChartBucket().storage(),
              async () => new Date(),
            ).execute(subject, limit),
        ),
        databaseNow: async () => new Date(Date.now() + 600_000),
        ...overrides,
      }),
    );
  }

  async function sweepAll(
    environments: readonly ErasureEnvironment[] = [
      'production',
      'sandbox',
      'control_plane',
    ],
    rounds = 12,
  ): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      for (const environment of environments) {
        await new RunEndUserErasureSweep(store, stepsFor(environment)).run(
          environment,
          'worker',
          20,
        );
      }
    }
  }

  async function sweepRounds(
    executors: ReturnType<typeof stepsFor>,
    environment: ErasureEnvironment,
    rounds: number,
  ): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      await new RunEndUserErasureSweep(store, executors).run(
        environment,
        'worker',
        20,
      );
    }
  }

  it('removes one End-User and leaves another Organization and End-User intact', async () => {
    const otherUser = {
      organizationId: ORG,
      endUserId: 'learner-real-other',
    };
    await store.start({
      ...SUBJECT,
      reason: 'real-store-proof',
      requestedBy: 'operator',
    });
    await completedIdempotencyRecord(idempotency, 'req_a', SUBJECT);
    await completedIdempotencyRecord(idempotency, 'req_b', otherUser);
    await completedIdempotencyRecord(
      idempotency,
      'req_other_org',
      SAME_ID_OTHER_ORG,
    );

    await sweepAll();

    const rows = await pool.query<{ request_id: string }>(
      `SELECT request_id FROM idempotency_records
       WHERE organization_id = ANY($1) ORDER BY request_id`,
      [[ORG, OTHER_ORG]],
    );
    expect(rows.rows.map((row) => row.request_id)).toEqual([
      'req_b',
      'req_other_org',
    ]);
  });

  it('retries a failed batch and then finishes it', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'retry-proof',
      requestedBy: 'operator',
    });
    await completedIdempotencyRecord(idempotency, 'req_retry', SUBJECT);
    let failures = 1;
    const flaky = stepsFor('production', {
      idempotencyRecords: {
        eraseBatch: async (subject, limit) => {
          if (failures > 0) {
            failures -= 1;
            throw databaseUnavailableError();
          }
          return {
            erased: await idempotencyErasure.eraseBatch(subject, limit),
            pending: 0,
          };
        },
      },
    });

    for (let round = 0; round < 12; round += 1) {
      await new RunEndUserErasureSweep(store, flaky).run(
        'production',
        'worker',
        20,
      );
    }
    const rows = await pool.query(
      `SELECT 1 FROM idempotency_records WHERE organization_id = $1 AND end_user_id = $2`,
      [ORG, SUBJECT.endUserId],
    );
    expect(rows.rowCount).toBe(0);
  });

  it('recovers a step left running when its worker died', async () => {
    const started = await store.start({
      ...SUBJECT,
      reason: 'crash-proof',
      requestedBy: 'operator',
    });
    await completedIdempotencyRecord(idempotency, 'req_crash', SUBJECT);
    const [crashed] = await store.claim('production', 'dead-worker', 1);
    if (crashed === undefined) throw new Error('expected a claim');
    // The worker dies: no record() arrives and the lease expires.
    await pool.query(
      `UPDATE end_user_erasure_steps
       SET lease_expires_at = now() - interval '1 second'
       WHERE operation_id = $1 AND environment = $2 AND step_name = $3`,
      [started.operationId, crashed.environment, crashed.stepName],
    );

    await sweepAll(['production']);
    const rows = await pool.query(
      `SELECT 1 FROM idempotency_records WHERE organization_id = $1 AND end_user_id = $2`,
      [ORG, SUBJECT.endUserId],
    );
    expect(rows.rowCount).toBe(0);
  });

  it('records an unavailable store as unresolved and keeps the claim', async () => {
    const started = await store.start({
      ...SUBJECT,
      reason: 'unavailable-proof',
      requestedBy: 'operator',
    });
    const unavailable = stepsFor('production', {
      pendingIdempotency: async () => {
        throw databaseUnavailableError();
      },
    });

    await new RunEndUserErasureSweep(store, unavailable).run(
      'production',
      'worker',
      20,
    );
    const status = await store.status(SUBJECT);
    expect(status?.operationId).toBe(started.operationId);
    expect(
      status?.steps.find(
        (step) =>
          step.stepName === 'drain' && step.environment === 'production',
      )?.lastErrorCode,
    ).toBe('database_unavailable');

    // The store returns: the same step finishes on the next sweeps.
    for (let round = 0; round < 4; round += 1) {
      await new RunEndUserErasureSweep(store, stepsFor('production')).run(
        'production',
        'worker',
        20,
      );
    }
    const recovered = await store.status(SUBJECT);
    expect(
      recovered?.steps.find(
        (step) =>
          step.stepName === 'drain' && step.environment === 'production',
      )?.status,
    ).toBe('completed');
  });

  it('anonymizes a late Speaking worker write that lands before the usage step', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'late-worker-proof',
      requestedBy: 'operator',
    });
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name)
       VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1)
       ON CONFLICT DO NOTHING`,
      [`ak_${ORG}`, ORG],
    );
    const usage = new PostgresUsageActorAnonymizationRepository(client);
    const executors = stepsFor('production', {
      usageRecords: {
        eraseBatch: async (subject, limit) => ({
          erased: await usage.anonymizeActorBatch(subject, limit),
          pending: 0,
        }),
      },
    });

    // Speaking stays held without a provider contract.
    await sweepRounds(executors, 'production', 2);
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, actor_id, service,
         operation, environment, outcome, http_status, billable_requests,
         metering_status, total_ms, created_at)
       VALUES ('req_late', $1, $2, $3, 'speaking', 'speaking.grading',
         'production', 'success', 200, 1, 'complete', 10, now())`,
      [ORG, `ak_${ORG}`, SUBJECT.endUserId],
    );
    const before = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_late'`,
    );
    expect(before.rows).toEqual([{ actor_id: SUBJECT.endUserId }]);

    // Usage waits for no live Speaking job, not for the held steps, so it still
    // runs while the provider contract is missing and anonymizes the write.
    await sweepRounds(executors, 'production', 3);

    const after = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_late'`,
    );
    expect(after.rows).toEqual([{ actor_id: null }]);
  });

  it('keeps another subject row for the usage store', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'survival',
      requestedBy: 'operator',
    });
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name)
       VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1)
       ON CONFLICT DO NOTHING`,
      [`ak_${ORG}`, ORG],
    );
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, actor_id, service,
         operation, environment, outcome, http_status, billable_requests,
         metering_status, total_ms, created_at)
       VALUES ('req_other_user', $1, $2, $3, 'writing', 'writing.task2.grade',
         'production', 'success', 200, 1, 'complete', 10, now())`,
      [ORG, `ak_${ORG}`, OTHER_USER.endUserId],
    );
    await sweepAll(['production']);
    const kept = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_other_user'`,
    );
    expect(kept.rows).toEqual([{ actor_id: OTHER_USER.endUserId }]);
  });

  it('erases a Sandbox chart upload through the sweep', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'chart-proof',
      requestedBy: 'operator',
    });
    const bucket = new ChartBucket();
    await sandboxPool.query(
      `INSERT INTO writing_chart_uploads
         (id, organization_id, end_user_id, environment, staging_key,
          published_key, content_type, byte_size, status, created_at,
          expires_at)
       VALUES ('chart_sandbox_sweep', $1, $2, 'sandbox', 'staging_sandbox',
         'published_sandbox', 'image/png', 1, 'open',
         now() - interval '2 hours', now() - interval '1 hour')`,
      [ORG, SUBJECT.endUserId],
    );
    bucket.staged.add('staging_sandbox');
    bucket.published.add('published_sandbox');
    try {
      const executors = (environment: ErasureEnvironment) =>
        stepsFor(environment, {
          writingChartUploads: reportedErasureStep(
            async (subject, limit) =>
              await new EraseWritingChartUploads(
                new PostgresWritingChartUploadRepository(sandboxClient),
                bucket.storage(),
                async () => new Date(),
              ).execute(subject, limit),
          ),
        });

      await sweepRounds(executors('sandbox'), 'sandbox', 3);

      const { rowCount } = await sandboxPool.query(
        `SELECT 1 FROM writing_chart_uploads WHERE id = 'chart_sandbox_sweep'`,
      );
      expect(rowCount).toBe(0);
    } finally {
      await sandboxPool.query(
        `DELETE FROM writing_chart_uploads WHERE id = 'chart_sandbox_sweep'`,
      );
    }
    expect(bucket.published.has('published_sandbox')).toBe(false);
  });

  it('erases the subject in both environments and keeps another Organization and End-User in both', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'two-environment-proof',
      requestedBy: 'operator',
    });
    // One row per environment for the subject, and the same identifier under
    // another Organization or as another End-User, in both databases.
    for (const runtime of [client, sandboxClient]) {
      const idempotencyStore = new PostgresIdempotencyRepository(runtime);
      await completedIdempotencyRecord(
        idempotencyStore,
        'req_subject',
        SUBJECT,
      );
      await completedIdempotencyRecord(
        idempotencyStore,
        'req_other_user',
        OTHER_USER_SAME_ORG,
      );
      await completedIdempotencyRecord(
        idempotencyStore,
        'req_other_org',
        SAME_ID_OTHER_ORG,
      );
    }
    await sandboxPool.query(
      `INSERT INTO writing_practice_session_assignments
         (session_key, organization_id, end_user_id, use_dev)
       VALUES ('session_two_env_subject', $1, $2, false),
              ('session_two_env_other_user', $1, $3, false),
              ('session_two_env_other_org', $4, $2, false)`,
      [ORG, SUBJECT.endUserId, OTHER_USER_SAME_ORG.endUserId, OTHER_ORG],
    );

    // The assignment step is held by the control-plane Writing provider
    // step, so the control plane must sweep too.
    await sweepAll(['production', 'sandbox', 'control_plane']);

    for (const runtime of [pool, sandboxPool]) {
      const rows = await runtime.query<{ request_id: string }>(
        `SELECT request_id FROM idempotency_records
         WHERE organization_id = ANY($1) ORDER BY request_id`,
        [[ORG, OTHER_ORG]],
      );
      expect(rows.rows.map((row) => row.request_id)).toEqual([
        'req_other_org',
        'req_other_user',
      ]);
    }
    const assignments = await sandboxPool.query<{ session_key: string }>(
      `SELECT session_key FROM writing_practice_session_assignments
       WHERE organization_id = ANY($1) ORDER BY session_key`,
      [[ORG, OTHER_ORG]],
    );
    expect(assignments.rows.map((row) => row.session_key)).toEqual([
      'session_two_env_other_org',
      'session_two_env_other_user',
    ]);
    await sandboxPool.query(
      `DELETE FROM writing_practice_session_assignments
       WHERE organization_id = ANY($1)`,
      [[ORG, OTHER_ORG]],
    );
  });
});
