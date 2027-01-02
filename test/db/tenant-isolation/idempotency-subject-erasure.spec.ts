import type { Pool } from 'pg';

import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

import {
  TEST_NOW,
  type TenantIsolationFixture,
  type TenantIsolationRedisClients,
  createTenantIdentity,
  createTenantIsolationRedisClients,
  resetTenantIsolation,
  seedTenantIsolation,
} from './fixtures';

const SUBJECT_A = 'end-user-a';
const SUBJECT_B = 'end-user-b';
const FINGERPRINT = 'a'.repeat(64);

let pool: Pool;
let redisClients: TenantIsolationRedisClients;
let fixture: TenantIsolationFixture;
let client: ReturnType<typeof createFixturePrismaClient>;
let erasure: PostgresIdempotencySubjectErasure;

interface RecordSeed {
  readonly organizationId: string;
  readonly key: string;
  readonly state: 'pending' | 'completed';
  readonly endUserId?: string;
  readonly meteringActorId?: string;
  readonly replayOwner?: string;
}

async function insertRecord(seed: RecordSeed): Promise<void> {
  await pool.query(
    `INSERT INTO idempotency_records
       (organization_id, operation, actor_scope, idempotency_key,
        request_fingerprint, state, request_id, response_status, response_body,
        metering_evidence, completed_at, expires_at, end_user_id)
     VALUES ($1, 'writing.task1.grade', '', $2, decode($3, 'hex'), $4, $5,
             $6, $7::jsonb, $8::jsonb, $9, $10, $11)`,
    [
      seed.organizationId,
      seed.key,
      FINGERPRINT,
      seed.state,
      `req_${seed.key}`,
      seed.state === 'completed' ? 200 : null,
      seed.state === 'completed' ? JSON.stringify({ ok: true }) : null,
      seed.meteringActorId === undefined
        ? null
        : JSON.stringify({ actorId: seed.meteringActorId }),
      seed.state === 'completed' ? TEST_NOW : null,
      new Date('2099-01-01T00:00:00.000Z'),
      seed.endUserId ?? null,
    ],
  );
  if (seed.replayOwner !== undefined) {
    await pool.query(
      `UPDATE idempotency_records SET response_body = $2::jsonb
       WHERE organization_id = $1 AND idempotency_key = $3`,
      [
        seed.organizationId,
        JSON.stringify({ end_user_id: seed.replayOwner }),
        seed.key,
      ],
    );
  }
}

beforeAll(async () => {
  pool = createTestPool();
  redisClients = createTenantIsolationRedisClients();
  client = createFixturePrismaClient(testDatabaseUrl());
  erasure = new PostgresIdempotencySubjectErasure(client);
});

beforeEach(async () => {
  await resetTenantIsolation(pool, redisClients.raw);
  const identityA = await createTenantIdentity(
    'https://tenant-a.example.test',
    'tenant-a-key',
  );
  const identityB = await createTenantIdentity(
    'https://tenant-b.example.test',
    'tenant-b-key',
  );
  fixture = await seedTenantIsolation(
    pool,
    identityA,
    identityB,
    generateOrganizationApiKey(TEST_NOW),
    generateOrganizationApiKey(TEST_NOW),
  );
  await insertRecord({
    organizationId: fixture.organizationA.id,
    key: 'subject-a-completed',
    state: 'completed',
    endUserId: SUBJECT_A,
  });
  await insertRecord({
    organizationId: fixture.organizationA.id,
    key: 'subject-a-metering',
    state: 'completed',
    meteringActorId: SUBJECT_A,
  });
  await insertRecord({
    organizationId: fixture.organizationA.id,
    key: 'subject-a-replay',
    state: 'completed',
    replayOwner: SUBJECT_A,
  });
  await insertRecord({
    organizationId: fixture.organizationA.id,
    key: 'subject-a-pending',
    state: 'pending',
    endUserId: SUBJECT_A,
  });
  await insertRecord({
    organizationId: fixture.organizationA.id,
    key: 'subject-b-completed',
    state: 'completed',
    endUserId: SUBJECT_B,
  });
  await insertRecord({
    organizationId: fixture.organizationB.id,
    key: 'subject-a-other-org',
    state: 'completed',
    endUserId: SUBJECT_A,
  });
});

afterAll(async () => {
  await client?.close();
  await pool?.end();
  await redisClients?.raw.quit();
});

describe('idempotency subject erasure', () => {
  it('counts the pending rows of one subject only', async () => {
    await expect(
      erasure.countPending({
        organizationId: fixture.organizationA.id,
        endUserId: SUBJECT_A,
      }),
    ).resolves.toBe(1);
  });

  it('deletes the subject in bounded batches and leaves everyone else intact', async () => {
    const subject = {
      organizationId: fixture.organizationA.id,
      endUserId: SUBJECT_A,
    };

    // The three completed rows match by a different subject marker each; the
    // pending row belongs to the drain step and is not counted (#2497).
    await expect(erasure.countErasable(subject)).resolves.toBe(3);
    await expect(erasure.eraseBatch(subject, 2)).resolves.toBe(2);
    await expect(erasure.countErasable(subject)).resolves.toBe(1);
    await expect(erasure.eraseBatch(subject, 2)).resolves.toBe(1);
    await expect(erasure.countErasable(subject)).resolves.toBe(0);
    await expect(erasure.eraseBatch(subject, 2)).resolves.toBe(0);

    const remaining = await pool.query<{ idempotency_key: string }>(
      `SELECT idempotency_key FROM idempotency_records
       WHERE organization_id = ANY($1) ORDER BY idempotency_key`,
      [[fixture.organizationA.id, fixture.organizationB.id]],
    );
    expect(remaining.rows.map((row) => row.idempotency_key)).toEqual([
      'subject-a-other-org',
      'subject-a-pending',
      'subject-b-completed',
    ]);
  });

  it('transfers erasure ownership when a second End-User reclaims an expired gateway record (#2770)', async () => {
    const repository = new PostgresIdempotencyRepository(client);
    const organizationId = fixture.organizationA.id;
    const key = 'reclaimed-expired-key';
    const operation = 'writing.task1.grade' as const;
    const subjectA = { organizationId, endUserId: SUBJECT_A };
    const subjectB = { organizationId, endUserId: SUBJECT_B };

    await expect(
      repository.reserve({
        organizationId,
        operation,
        actorScope: '',
        idempotencyKey: key,
        fingerprintHex: 'c'.repeat(64),
        requestId: 'req_expired_a',
        endUserId: SUBJECT_A,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_expired_a' });

    await pool.query(
      `UPDATE idempotency_records
       SET expires_at = now() - interval '1 hour'
       WHERE organization_id = $1 AND idempotency_key = $2`,
      [organizationId, key],
    );

    await expect(
      repository.reserve({
        organizationId,
        operation,
        actorScope: '',
        idempotencyKey: key,
        fingerprintHex: 'd'.repeat(64),
        requestId: 'req_reclaimed_b',
        endUserId: SUBJECT_B,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_reclaimed_b' });

    const ownerAfterReclaim = await pool.query<{ end_user_id: string | null }>(
      `SELECT end_user_id FROM idempotency_records
       WHERE organization_id = $1 AND idempotency_key = $2`,
      [organizationId, key],
    );
    expect(ownerAfterReclaim.rows[0]?.end_user_id).toBe(SUBJECT_B);

    await expect(erasure.countPending(subjectA)).resolves.toBe(1);
    await expect(erasure.countPending(subjectB)).resolves.toBe(1);

    await repository.complete({
      organizationId,
      operation,
      actorScope: '',
      idempotencyKey: key,
      requestId: 'req_reclaimed_b',
      responseStatus: 200,
      responseBody: { ok: true },
    });

    await expect(erasure.countErasable(subjectA)).resolves.toBe(3);
    await expect(erasure.eraseBatch(subjectA, 10)).resolves.toBe(3);

    const afterSubjectAErasure = await pool.query<{
      end_user_id: string | null;
    }>(
      `SELECT end_user_id FROM idempotency_records
       WHERE organization_id = $1 AND idempotency_key = $2`,
      [organizationId, key],
    );
    expect(afterSubjectAErasure.rows).toEqual([{ end_user_id: SUBJECT_B }]);

    await expect(erasure.countErasable(subjectB)).resolves.toBe(2);
    await expect(erasure.eraseBatch(subjectB, 10)).resolves.toBe(2);
    await expect(erasure.countErasable(subjectB)).resolves.toBe(0);
  });
});
