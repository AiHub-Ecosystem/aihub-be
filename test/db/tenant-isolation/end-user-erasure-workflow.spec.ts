import type { Pool } from 'pg';

import { END_USER_ERASURE_STEPS } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const ORGANIZATION = 'org_erasure_a';
const OTHER_ORGANIZATION = 'org_erasure_b';
const SUBJECT: ErasureSubject = {
  organizationId: ORGANIZATION,
  endUserId: 'end-user-a',
};

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let store: PostgresEndUserErasureRepository;

async function start(subject = SUBJECT, requestedBy = 'operator_1') {
  return store.start({
    organizationId: subject.organizationId,
    endUserId: subject.endUserId,
    reason: 'support-reference',
    requestedBy,
  });
}

async function completeAllSteps(operationId: string): Promise<void> {
  await pool.query(
    `UPDATE end_user_erasure_steps SET status = 'completed'
     WHERE operation_id = $1`,
    [operationId],
  );
}

beforeAll(() => {
  pool = createTestPool();
  client = createFixturePrismaClient(testDatabaseUrl());
  store = new PostgresEndUserErasureRepository(client);
});

beforeEach(async () => {
  await pool.query(
    'TRUNCATE end_user_erasure_steps, end_user_erasure_workflows',
  );
});

afterAll(async () => {
  await client?.close();
  await pool?.end();
});

describe('end-user erasure workflow', () => {
  it('starts one workflow per active subject and reuses it', async () => {
    const first = await start();
    const second = await start();

    expect(first.created).toBe(true);
    expect(second).toEqual({ operationId: first.operationId, created: false });
    const steps = await pool.query<{ count: string }>(
      'SELECT count(*) FROM end_user_erasure_steps WHERE operation_id = $1',
      [first.operationId],
    );
    expect(Number(steps.rows[0]?.count)).toBe(END_USER_ERASURE_STEPS.length);
  });

  it('returns the same operation when a start request is retried', async () => {
    const first = await start();
    const [second, third] = await Promise.all([start(), start()]);

    expect(second).toEqual({ operationId: first.operationId, created: false });
    expect(third).toEqual({ operationId: first.operationId, created: false });
    const workflows = await pool.query<{ count: string }>(
      `SELECT count(*) FROM end_user_erasure_workflows
       WHERE organization_id = $1 AND end_user_id = $2`,
      [SUBJECT.organizationId, SUBJECT.endUserId],
    );
    expect(workflows.rows[0]?.count).toBe('1');
  });

  it('keeps another subject and another Organization independent', async () => {
    const first = await start();
    const otherSubject = await start({ ...SUBJECT, endUserId: 'end-user-b' });
    const otherOrg = await start({
      organizationId: OTHER_ORGANIZATION,
      endUserId: SUBJECT.endUserId,
    });

    expect(
      new Set([
        first.operationId,
        otherSubject.operationId,
        otherOrg.operationId,
      ]).size,
    ).toBe(3);
    await expect(store.isFenced(SUBJECT)).resolves.toBe(true);
    await expect(
      store.isFenced({ ...SUBJECT, endUserId: 'end-user-b' }),
    ).resolves.toBe(true);
  });

  it('claims only the drain step first and fences concurrent workers', async () => {
    const { operationId } = await start();
    const claims = await store.claim('production', 'worker_1', 10);

    expect(claims.map((claim) => claim.stepName)).toEqual(['drain']);
    expect(claims[0]?.subject).toEqual(SUBJECT);
    expect(claims[0]?.operationId).toBe(operationId);

    await expect(store.claim('production', 'worker_2', 10)).resolves.toEqual(
      [],
    );
  });

  it('reaches a workflow outside the oldest limit when the older ones are stuck', async () => {
    const older: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const { operationId } = await start({
        ...SUBJECT,
        endUserId: `older-${index}`,
      });
      older.push(operationId);
    }
    // Each older workflow parks on its drain (a human decision), so its later
    // steps stay pending but can never be claimed.
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'action_required'
       WHERE operation_id = ANY($1) AND environment = 'production'
         AND step_name = 'drain'`,
      [older],
    );
    // One more waits on a future drain not_before, which matches a lease check
    // but is not claimable now.
    const waiting = await start({ ...SUBJECT, endUserId: 'waiting' });
    await pool.query(
      `UPDATE end_user_erasure_steps SET not_before = now() + interval '1 hour'
       WHERE operation_id = $1 AND environment = 'production'
         AND step_name = 'drain'`,
      [waiting.operationId],
    );
    const last = await start({ ...SUBJECT, endUserId: 'still-runs' });

    const claims = await store.claim('production', 'worker_1', 20);
    expect(claims.map((claim) => claim.operationId)).toContain(
      last.operationId,
    );
  });

  it('scopes each claim to one workflow so B cannot skip its own drain', async () => {
    const b = await start({ ...SUBJECT, endUserId: 'end-user-b' });
    const a = await start();

    const claims = await store.claim('production', 'worker_1', 10);
    expect(claims.map((claim) => claim.operationId).sort()).toEqual(
      [a.operationId, b.operationId].sort(),
    );
    expect(claims.map((claim) => claim.stepName)).toEqual(['drain', 'drain']);
    const leaked = await pool.query<{ count: string }>(
      `SELECT count(*) FROM end_user_erasure_steps
       WHERE operation_id = $1 AND environment = 'production'
         AND step_name = 'writing_chart_uploads' AND status = 'running'`,
      [b.operationId],
    );
    expect(leaked.rows[0]?.count).toBe('0');
  });

  it('sees a control-plane hold release when claiming the runtime environment', async () => {
    const { operationId } = await start();
    for (const name of [
      'drain',
      'writing_chart_uploads',
      'speaking_audio',
      'idempotency_records',
    ]) {
      await pool.query(
        `UPDATE end_user_erasure_steps SET status = 'completed'
         WHERE operation_id = $1 AND environment = 'production' AND step_name = $2`,
        [operationId, name],
      );
    }
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'completed'
       WHERE operation_id = $1 AND environment = 'control_plane'
         AND step_name = 'speaking_provider'`,
      [operationId],
    );

    const claims = await store.claim('production', 'worker_1', 10);
    expect(claims.map((claim) => claim.stepName)).toContain(
      'speaking_grading_jobs',
    );
  });

  it('refuses a late result from a stale claim token', async () => {
    await start();
    const [claimed] = await store.claim('production', 'worker_1', 10);
    if (claimed === undefined) throw new Error('expected a claim');

    await pool.query(
      `UPDATE end_user_erasure_steps SET claim_token = claim_token + 1
       WHERE operation_id = $1 AND step_name = $2`,
      [claimed.operationId, claimed.stepName],
    );

    await expect(
      store.record(claimed, { kind: 'completed', evidence: { erased: 1 } }),
    ).resolves.toBe(false);
  });

  it('reclaims a running step whose lease expired', async () => {
    await start();
    const [claimed] = await store.claim('production', 'worker_1', 10);
    if (claimed === undefined) throw new Error('expected a claim');
    await pool.query(
      `UPDATE end_user_erasure_steps SET lease_expires_at = now() - interval '1 second'
       WHERE operation_id = $1 AND step_name = $2`,
      [claimed.operationId, claimed.stepName],
    );

    const reclaimed = await store.claim('production', 'worker_2', 10);
    expect(reclaimed.map((claim) => claim.stepName)).toEqual(['drain']);
  });

  it('defers a claim until not_before', async () => {
    await start();
    const [claimed] = await store.claim('production', 'worker_1', 10);
    if (claimed === undefined) throw new Error('expected a claim');
    await store.record(claimed, {
      kind: 'unresolved',
      errorCode: 'database_unavailable',
      notBefore: new Date(Date.now() + 60_000),
    });

    await expect(store.claim('production', 'worker_1', 10)).resolves.toEqual(
      [],
    );
  });

  it('completes the workflow only when every step completed', async () => {
    const { operationId } = await start();
    await expect(store.finalize(operationId)).resolves.toBe('in_progress');
    await completeAllSteps(operationId);

    await expect(store.finalize(operationId)).resolves.toBe('completed');
    await expect(store.isFenced(SUBJECT)).resolves.toBe(false);
  });

  it('re-evaluates a time-held logs step and completes the workflow once due', async () => {
    const { operationId } = await start();
    await completeAllSteps(operationId);
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'held'
       WHERE operation_id = $1 AND step_name = 'logs'`,
      [operationId],
    );
    await pool.query(
      `UPDATE end_user_erasure_workflows
       SET fence_started_at = now() - interval '31 days'
       WHERE operation_id = $1`,
      [operationId],
    );

    const claims = await store.claim('control_plane', 'worker_1', 10);
    expect(claims.map((claim) => claim.stepName)).toContain('logs');
    const logs = claims.find((claim) => claim.stepName === 'logs');
    if (logs === undefined) throw new Error('expected a logs claim');
    await expect(
      store.record(logs, {
        kind: 'completed',
        evidence: { retention_days: 30 },
      }),
    ).resolves.toBe(true);
    await expect(store.status(SUBJECT)).resolves.toMatchObject({
      status: 'completed',
    });
  });

  it('reports the status and releases the fence on abandon', async () => {
    const { operationId } = await start();
    await expect(store.status(SUBJECT)).resolves.toMatchObject({
      operationId,
      status: 'in_progress',
    });

    await expect(
      store.abandon(SUBJECT, 'operator_2', 'subject requested it'),
    ).resolves.toBe(true);
    await expect(store.isFenced(SUBJECT)).resolves.toBe(false);
    const rows = await pool.query(
      'SELECT status FROM end_user_erasure_workflows WHERE operation_id = $1',
      [operationId],
    );
    expect(rows.rows[0]).toEqual({ status: 'abandoned' });
  });

  it('resumes unresolved and action_required steps', async () => {
    const { operationId } = await start();
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'action_required'
       WHERE operation_id = $1 AND step_name = 'writing_provider'`,
      [operationId],
    );

    await expect(
      store.resume(SUBJECT, 'operator_3', 'provider fixed'),
    ).resolves.toBe(true);
    const rows = await pool.query<{ status: string }>(
      `SELECT status FROM end_user_erasure_steps
       WHERE operation_id = $1 AND step_name = 'writing_provider'`,
      [operationId],
    );
    expect(rows.rows[0]).toEqual({ status: 'pending' });
  });

  it('resumes and records the audit actor and reason in one transaction', async () => {
    const { operationId } = await start();
    await pool.query(
      `UPDATE end_user_erasure_steps SET status = 'action_required'
       WHERE operation_id = $1 AND step_name = 'writing_provider'`,
      [operationId],
    );

    await expect(
      store.resume(SUBJECT, 'operator_3', 'provider fixed'),
    ).resolves.toBe(true);
    const rows = await pool.query<{
      status: string;
      resume_actor: string | null;
      resume_reason: string | null;
    }>(
      `SELECT status, resume_actor, resume_reason
       FROM end_user_erasure_workflows WHERE operation_id = $1`,
      [operationId],
    );
    expect(rows.rows[0]).toEqual({
      status: 'in_progress',
      resume_actor: 'operator_3',
      resume_reason: 'provider fixed',
    });
  });

  it('accumulates batch evidence and keeps the last outcome reason', async () => {
    await start();
    const [first] = await store.claim('production', 'worker_1', 10);
    if (first === undefined) throw new Error('expected a claim');
    await expect(
      store.record(first, { kind: 'progress', evidence: { erased: 2 } }),
    ).resolves.toBe(true);
    const [second] = await store.claim('production', 'worker_2', 10);
    if (second === undefined) throw new Error('expected a claim');
    await expect(
      store.record(second, {
        kind: 'unresolved',
        errorCode: 'database_unavailable',
      }),
    ).resolves.toBe(true);

    const rows = await pool.query<{
      completion_evidence: { erased?: number };
      last_error_code: string | null;
    }>(
      `SELECT completion_evidence, last_error_code
       FROM end_user_erasure_steps WHERE operation_id = $1 AND step_name = 'drain'`,
      [first.operationId],
    );
    expect(rows.rows[0]).toEqual({
      completion_evidence: {
        erased: 2,
        batch_count: 1,
        batches: [{ erased: 2 }],
      },
      last_error_code: 'database_unavailable',
    });
    const status = await store.status(SUBJECT);
    expect(
      status?.steps.find((step) => step.stepName === 'drain'),
    ).toMatchObject({
      lastErrorCode: 'database_unavailable',
    });
  });

  it('sums batch counters but keeps the latest snapshot values', async () => {
    await start();
    const [first] = await store.claim('production', 'worker_1', 10);
    if (first === undefined) throw new Error('expected a claim');
    await store.record(first, {
      kind: 'progress',
      evidence: { erased: 2, pending: 10, checked_at: 'first' },
    });
    const [second] = await store.claim('production', 'worker_2', 10);
    if (second === undefined) throw new Error('expected a claim');
    await store.record(second, {
      kind: 'completed',
      evidence: { erased: 1, pending: 0, checked_at: 'second' },
    });

    const rows = await pool.query<{ completion_evidence: unknown }>(
      `SELECT completion_evidence
       FROM end_user_erasure_steps WHERE operation_id = $1 AND step_name = 'drain'`,
      [first.operationId],
    );
    expect(rows.rows[0]).toEqual({
      completion_evidence: {
        erased: 3,
        pending: 0,
        checked_at: 'second',
        batch_count: 2,
        batches: [
          { erased: 2, pending: 10 },
          { erased: 1, pending: 0 },
        ],
      },
    });
  });

  it('keeps each batch beside the summed counters', async () => {
    await start();
    const batches = [
      { erased: 2, pending: 10 },
      { erased: 1, pending: 4 },
      { erased: 0, pending: 0 },
    ];
    for (const [index, evidence] of batches.entries()) {
      const [step] = await store.claim('production', `worker_${index}`, 10);
      if (step === undefined) throw new Error('expected a claim');
      await store.record(step, { kind: 'progress', evidence });
    }

    const rows = await pool.query<{ completion_evidence: unknown }>(
      `SELECT completion_evidence
       FROM end_user_erasure_steps WHERE operation_id = (
         SELECT operation_id FROM end_user_erasure_workflows
         WHERE organization_id = $1 AND end_user_id = $2
       ) AND environment = 'production' AND step_name = 'drain'`,
      [SUBJECT.organizationId, SUBJECT.endUserId],
    );
    expect(rows.rows[0]).toEqual({
      completion_evidence: {
        erased: 3,
        pending: 0,
        batch_count: batches.length,
        batches,
      },
    });
  });
});
