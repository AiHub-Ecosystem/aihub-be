import type { Pool } from 'pg';

import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import { endUserErasureStepExecutors } from '@/modules/privacy/application/end-user-erasure-step-executors';
import { RunEndUserErasureSweep } from '@/modules/privacy/application/run-end-user-erasure-sweep';
import type { ErasureEnvironment } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';

import { erasureStepFixture } from '../../support/privacy/end-user-erasure-step-fixture';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { SHARED_OPERATION } from './fixtures';

// #2259: drives the real sweep over the real idempotency and workflow stores
// for both tiers, with only the subject stores faked per step.

const ORG = 'org_real_store_erasure';
const OTHER_ORG = 'org_real_store_erasure_other';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-real' };
const SAME_ID_OTHER_ORG = {
  organizationId: OTHER_ORG,
  endUserId: 'learner-real',
};

describe('end-user erasure sweep with real stores', () => {
  const pool: Pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  const store = new PostgresEndUserErasureRepository(client);
  const idempotency = new PostgresIdempotencyRepository(client);
  const idempotencyErasure = new PostgresIdempotencySubjectErasure(client);

  beforeAll(async () => {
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
    await pool.end();
  });

  afterEach(async () => {
    await pool.query(
      `DELETE FROM usage_records WHERE organization_id = ANY($1)`,
      [[ORG, OTHER_ORG]],
    );
  });

  async function record(
    requestId: string,
    subject: typeof SUBJECT,
  ): Promise<void> {
    const input = {
      organizationId: subject.organizationId,
      operation: SHARED_OPERATION,
      actorScope: subject.endUserId,
      endUserId: subject.endUserId,
      idempotencyKey: `key_${requestId}`,
      fingerprintHex: 'a'.repeat(64),
      requestId,
      expiresAt: new Date(Date.now() + 86_400_000),
    };
    await idempotency.reserve(input);
    await idempotency.complete({
      ...input,
      responseStatus: 200,
      responseBody: { marker: requestId },
      meteringEvidence: { actorId: subject.endUserId },
    });
  }

  function steps(overrides: Parameters<typeof erasureStepFixture>[0] = {}) {
    return endUserErasureStepExecutors(
      erasureStepFixture({
        idempotency: idempotencyErasure,
        databaseNow: async () => new Date(Date.now() + 600_000),
        ...overrides,
      }),
    );
  }

  async function sweepAll(
    executors: ReturnType<typeof steps>,
    environments: readonly ErasureEnvironment[] = [
      'production',
      'sandbox',
      'control_plane',
    ],
    rounds = 12,
  ): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      for (const environment of environments) {
        await new RunEndUserErasureSweep(store, executors).run(
          environment,
          'worker',
          20,
        );
      }
    }
  }

  async function sweepRounds(
    executors: ReturnType<typeof steps>,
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
    await record('req_a', SUBJECT);
    await record('req_b', otherUser);
    await record('req_other_org', SAME_ID_OTHER_ORG);

    await sweepAll(steps());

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
    await record('req_retry', SUBJECT);
    let failures = 1;
    const flaky = steps({
      idempotency: {
        countPending: idempotencyErasure.countPending.bind(idempotencyErasure),
        eraseBatch: async (subject, limit) => {
          if (failures > 0) {
            failures -= 1;
            throw databaseUnavailableError();
          }
          return await idempotencyErasure.eraseBatch(subject, limit);
        },
      },
    });

    await sweepAll(flaky, ['production']);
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
    await record('req_crash', SUBJECT);
    const [crashed] = await store.claim('production', 'dead-worker', 1);
    if (crashed === undefined) throw new Error('expected a claim');
    // The worker dies: no record() arrives and the lease expires.
    await pool.query(
      `UPDATE end_user_erasure_steps
       SET lease_expires_at = now() - interval '1 second'
       WHERE operation_id = $1 AND environment = $2 AND step_name = $3`,
      [started.operationId, crashed.environment, crashed.stepName],
    );

    await sweepAll(steps(), ['production']);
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
    const unavailable = steps({
      idempotency: {
        countPending: async () => {
          throw databaseUnavailableError();
        },
        eraseBatch: async () => 0,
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
    const executors = steps({ usage });

    // Speaking stays held without a provider contract, so usage waits too.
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

    // The provider contract arrives: jobs and ownership finish, then usage
    // runs after them and anonymizes the late write.
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE operation_id = (
         SELECT operation_id FROM end_user_erasure_workflows
         WHERE organization_id = $1 AND end_user_id = $2
           AND status IN ('in_progress', 'action_required')
       ) AND step_name = 'speaking_provider'`,
      [ORG, SUBJECT.endUserId],
    );
    await sweepRounds(executors, 'production', 3);

    const after = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_late'`,
    );
    expect(after.rows).toEqual([{ actor_id: null }]);
  });
});
