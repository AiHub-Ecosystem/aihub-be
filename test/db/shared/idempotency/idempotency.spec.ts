import type { Pool } from 'pg';

import { isRecord } from '@/common/is-record';
import { ORGANIZATION_CREATE_OPERATION } from '@/modules/idempotency/application/idempotency-operation';
import type {
  CompleteIdempotencyInput,
  ReserveIdempotencyInput,
} from '@/modules/idempotency/application/idempotency-repository.port';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { prismaFromQueryFake } from '@/modules/persistence/testing/query-fake-client';

import { createTestPool } from '../database';

const ORGANIZATION_ID = 'org_acme';
const OTHER_ORGANIZATION_ID = 'org_other';
const OPERATION = 'organizations.invitations.create' as const;
const FINGERPRINT = 'a'.repeat(64);

let pool: Pool;
let repository: PostgresIdempotencyRepository;

/**
 * The repository over the spec's own `pg` pool, so the statements it issues
 * are the ones the engine sees and no Prisma path is between them.
 */
function client() {
  const query = async (text: string, values: readonly unknown[]) => {
    const result = await pool.query<Record<string, unknown>>(text, [...values]);
    return result.rows;
  };
  // Organization-scoped keys run in the Organization seam's transaction (#785).
  return prismaFromQueryFake({
    query,
    transaction: (callback) => callback({ query }),
  });
}

function reserveInput(
  actorScope: string,
  requestId: string,
  idempotencyKey = 'invite-1',
): ReserveIdempotencyInput {
  return {
    organizationId: ORGANIZATION_ID,
    operation: OPERATION,
    actorScope,
    idempotencyKey,
    fingerprintHex: FINGERPRINT,
    requestId,
    // Relative to now: a fixed instant expires the record once the calendar
    // passes it, and an expired record is reclaimable rather than replayed.
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  };
}

function completeInput(
  actorScope: string,
  requestId: string,
): CompleteIdempotencyInput {
  return {
    organizationId: ORGANIZATION_ID,
    operation: OPERATION,
    actorScope,
    idempotencyKey: 'invite-1',
    requestId,
    responseStatus: 201,
    responseBody: { invitationId: 'oiv_1' },
  };
}

async function seedOrganizations(): Promise<void> {
  await pool.query(
    `INSERT INTO organizations (id, name, status)
     VALUES ($1, $2, 'active'), ($3, $4, 'active')
     ON CONFLICT (id) DO NOTHING`,
    [
      ORGANIZATION_ID,
      `Organization ${ORGANIZATION_ID}`,
      OTHER_ORGANIZATION_ID,
      `Organization ${OTHER_ORGANIZATION_ID}`,
    ],
  );
}

describe('Postgres idempotency management scope', () => {
  beforeAll(async () => {
    pool = createTestPool();
    repository = new PostgresIdempotencyRepository(client());
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE idempotency_records');
    await seedOrganizations();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('keys records by Organization, operation, actor scope, and key with null Organizations distinct from none', async () => {
    const result = await pool.query<{ definition: string }>(`
      SELECT pg_get_indexdef(indexrelid) AS definition
      FROM pg_index
      WHERE indrelid = 'idempotency_records'::regclass
        AND indisunique
    `);

    expect(result.rows.map((row) => row.definition)).toEqual([
      expect.stringContaining(
        '(organization_id, operation, actor_scope, idempotency_key) NULLS NOT DISTINCT',
      ),
    ]);
  });

  it('prunes expired records in bounded batches and preserves pending and live rows', async () => {
    const base = reserveInput('usr_owner', 'req_cleanup');
    await repository.reserve({ ...base, idempotencyKey: 'expired-1' });
    await repository.reserve({ ...base, idempotencyKey: 'expired-2' });
    await repository.reserve({ ...base, idempotencyKey: 'expired-3' });
    await repository.reserve({ ...base, idempotencyKey: 'pending' });
    await repository.reserve({ ...base, idempotencyKey: 'live' });
    await pool.query(
      `UPDATE idempotency_records
       SET expires_at = now() - interval '1 hour'
       WHERE idempotency_key IN ('expired-1', 'expired-2', 'expired-3')`,
    );
    await pool.query(
      `UPDATE idempotency_records
       SET expires_at = now() + interval '1 hour'
       WHERE idempotency_key IN ('pending', 'live')`,
    );

    await expect(repository.cleanupExpired(undefined, 2)).resolves.toBe(2);
    await expect(repository.cleanupExpired(undefined, 2)).resolves.toBe(1);
    await expect(repository.cleanupExpired(undefined, 2)).resolves.toBe(0);

    const remaining = await pool.query<{
      readonly idempotency_key: string;
    }>(
      'SELECT idempotency_key FROM idempotency_records ORDER BY idempotency_key',
    );
    expect(
      remaining.rows.map(({ idempotency_key }) => idempotency_key),
    ).toEqual(['live', 'pending']);
  });

  it('keeps the same key independent across callers and Organizations', async () => {
    await expect(
      repository.reserve(reserveInput('usr_owner', 'req_owner')),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_owner' });
    await expect(
      repository.reserve(reserveInput('usr_admin', 'req_admin')),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_admin' });
    await expect(
      repository.reserve({
        ...reserveInput('usr_owner', 'req_other_org'),
        organizationId: OTHER_ORGANIZATION_ID,
      }),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_other_org' });

    await repository.complete(completeInput('usr_owner', 'req_owner'));
    await expect(
      repository.reserve(reserveInput('usr_owner', 'req_replay')),
    ).resolves.toEqual({
      kind: 'replay',
      responseStatus: 201,
      responseBody: { invitationId: 'oiv_1' },
    });
  });

  it('does not find a completed graded request for the same actor and key in another Organization', async () => {
    const organizationIdempotencyKey = 'graded-request-1';
    const gradedOperation = 'writing.task1.grade' as const;
    const otherOrganizationInput: ReserveIdempotencyInput = {
      organizationId: OTHER_ORGANIZATION_ID,
      operation: gradedOperation,
      actorScope: '',
      idempotencyKey: organizationIdempotencyKey,
      fingerprintHex: FINGERPRINT,
      requestId: 'req_graded_other_org',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    };

    await expect(repository.reserve(otherOrganizationInput)).resolves.toEqual({
      kind: 'claimed',
      requestId: otherOrganizationInput.requestId,
    });
    await repository.complete({
      organizationId: OTHER_ORGANIZATION_ID,
      operation: gradedOperation,
      actorScope: '',
      idempotencyKey: organizationIdempotencyKey,
      requestId: otherOrganizationInput.requestId,
      responseStatus: 200,
      responseBody: { marker: 'other-organization-response' },
    });

    const sameRequestInCallerOrganization = {
      ...otherOrganizationInput,
      organizationId: ORGANIZATION_ID,
      requestId: 'req_graded_caller_org',
    };
    await expect(
      repository.reserve(sameRequestInCallerOrganization),
    ).resolves.toEqual({
      kind: 'claimed',
      requestId: sameRequestInCallerOrganization.requestId,
    });
    await expect(
      repository.findCompletedMatch({
        organizationId: ORGANIZATION_ID,
        operation: gradedOperation,
        actorScope: '',
        idempotencyKey: organizationIdempotencyKey,
        fingerprintHex: FINGERPRINT,
      }),
    ).resolves.toBeUndefined();
  });

  it('allows one concurrent claim for one scoped key', async () => {
    const results = await Promise.all([
      repository.reserve(reserveInput('usr_owner', 'req_1')),
      repository.reserve(reserveInput('usr_owner', 'req_2')),
    ]);

    expect(results.filter((result) => result.kind === 'claimed')).toHaveLength(
      1,
    );
    expect(results).toContainEqual({ kind: 'conflict', reason: 'pending' });
  });

  it('replays an Account-scoped record that names no Organization', async () => {
    const accountScoped = {
      ...reserveInput('usr_owner', 'req_create'),
      organizationId: null,
      operation: ORGANIZATION_CREATE_OPERATION,
    };

    await expect(repository.reserve(accountScoped)).resolves.toEqual({
      kind: 'claimed',
      requestId: 'req_create',
    });
    await expect(
      repository.reserve({ ...accountScoped, requestId: 'req_race' }),
    ).resolves.toEqual({ kind: 'conflict', reason: 'pending' });
    await expect(
      repository.reserve({
        ...accountScoped,
        actorScope: 'usr_other',
        requestId: 'req_other_caller',
      }),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_other_caller' });

    await repository.complete({
      ...completeInput('usr_owner', 'req_create'),
      organizationId: null,
      operation: ORGANIZATION_CREATE_OPERATION,
      responseBody: { organizationId: 'org_new' },
    });

    await expect(
      repository.reserve({ ...accountScoped, requestId: 'req_replay' }),
    ).resolves.toEqual({
      kind: 'replay',
      responseStatus: 201,
      responseBody: { organizationId: 'org_new' },
    });
  });

  it('keeps Sandbox and Production keys independent in PostgreSQL and treats legacy empty actor_scope rows as expired misses (#2402)', async () => {
    const service = new IdempotencyService(repository);
    const decode = (value: unknown) => {
      if (!isRecord(value) || typeof value['env'] !== 'string') {
        throw new Error('invalid replay shape');
      }
      return { env: value['env'] };
    };
    const base = {
      organizationId: ORGANIZATION_ID,
      operation: 'writing.task1.grade' as const,
      idempotencyKey: 'cross-env-pg-1',
      actorId: 'student_declared',
      requestBody: { essay: 'shared body' },
      timeoutMs: 60_000,
      signal: AbortSignal.timeout(60_000),
      deadlineAt: new Date(Date.now() + 60_000),
    };

    // Production keeps actor_scope = '' and omits environment from the digest
    // so pre-change and N-1 Production replays remain readable across cutover,
    // while Sandbox isolates into actor_scope = 'sandbox' (#2402).
    await repository.reserve({
      organizationId: ORGANIZATION_ID,
      operation: base.operation,
      actorScope: '',
      idempotencyKey: base.idempotencyKey,
      fingerprintHex: FINGERPRINT,
      requestId: 'req_legacy_sbx',
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      service.execute(
        { ...base, environment: 'sandbox', requestId: 'req_sbx_1' },
        async () => ({ env: 'sandbox' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'sandbox' }, replay: false });
    await expect(
      service.execute(
        { ...base, environment: 'sandbox', requestId: 'req_sbx_replay' },
        async () => ({ env: 'must-not-run' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'sandbox' }, replay: true });

    // Reverse direction on a fresh key: Production first, then Sandbox.
    const reverse = {
      ...base,
      idempotencyKey: 'cross-env-pg-2',
    };
    await expect(
      service.execute(
        { ...reverse, environment: 'production', requestId: 'req_prod_1' },
        async () => ({ env: 'production' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'production' }, replay: false });
    await expect(
      service.execute(
        { ...reverse, environment: 'sandbox', requestId: 'req_sbx_2' },
        async () => ({ env: 'sandbox-second' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'sandbox-second' }, replay: false });
    await expect(
      service.execute(
        {
          ...reverse,
          environment: 'production',
          requestId: 'req_prod_replay',
        },
        async () => ({ env: 'must-not-run' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'production' }, replay: true });
  });
});
