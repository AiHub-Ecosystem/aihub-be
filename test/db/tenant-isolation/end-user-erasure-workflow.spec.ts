import type { Pool } from 'pg';

import type { ErasureSubject } from '@/modules/idempotency/application/subject-erasure.port';
import { END_USER_ERASURE_STEPS } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';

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

    await expect(store.resume(SUBJECT)).resolves.toBe(true);
    const rows = await pool.query<{ status: string }>(
      `SELECT status FROM end_user_erasure_steps
       WHERE operation_id = $1 AND step_name = 'writing_provider'`,
      [operationId],
    );
    expect(rows.rows[0]).toEqual({ status: 'pending' });
  });
});
