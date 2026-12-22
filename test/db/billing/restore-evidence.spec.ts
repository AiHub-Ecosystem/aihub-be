import type { Pool } from 'pg';
import { ulid } from 'ulid';

import type { RestoreBaseline } from '@/cli/commands/restore/restore-baseline';
import {
  RestoreEvidenceCliStore,
  type RestoreSandboxBudget,
} from '@/cli/commands/restore/restore-evidence-cli-store';
import { operationalEvidence } from '@/cli/commands/restore/restore-gate';
import { compareBillingAgainstBaseline } from '@/cli/commands/restore/restore-guard';
import type { RestoreRedisClient } from '@/cli/commands/restore/restore-redis-evidence';
import {
  type BillingIdentityQueryClient,
  PostgresBillingIdentityReader,
} from '@/modules/metering/billing/infrastructure/postgres-billing-identities';
import { quotaKeyForMonth } from '@/modules/metering/quota/application/quota-key';
import { QUOTA_TTL_SECONDS } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import { exampleBaseline } from '../../support/restore/restore-baseline.fixture';

import {
  createSandboxTestRedis,
  createTestPool,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

// #2440: the restore evidence store over real PostgreSQL and Redis. The
// "restore" is modelled by deleting rows a later snapshot had, so every
// scenario is the same comparison an operator runs after a real one.

const ORG = 'org_restore_evidence';
const TRIAL_API_KEY_ID = 'ak_restore_evidence_trial';
const CREATOR = `usr_${ulid()}`;
const MONTH = '2026-12';
const RESTORE_POINT = '2026-12-20T09:00:00.000Z';
const CAPTURED_AT = '2026-12-20T10:00:00.000Z';
const NOW = new Date('2026-12-20T10:05:00.000Z');

let controlPlane: Pool;
let redis: ReturnType<typeof createSandboxTestRedis>;
let client: ReturnType<typeof createFixturePrismaClient>;
let store: RestoreEvidenceCliStore;

const allowance: {
  value: {
    monthlyLimit: number;
    reserved: number;
    sharedMonthlyLimit: number;
    sharedReserved: number;
  } | null;
} = { value: null };
// Like the admission repository, the budget counts the real rows, so a
// restored older database visibly lowers what is consumed.
const budget: RestoreSandboxBudget = {
  allowanceFor: async (organizationId) => {
    if (allowance.value === null) return null;
    const reserved = await countedRows(
      `SELECT count(*)::int AS count FROM sandbox_dispatch_reservations
       WHERE organization_id = $1 AND status = 'reserved'
         AND month_start = DATE '2026-12-01'`,
      [organizationId],
    );
    const sharedReserved = await countedRows(
      `SELECT count(*)::int AS count FROM sandbox_dispatch_reservations
       WHERE status = 'reserved' AND month_start = DATE '2026-12-01'`,
    );
    return { ...allowance.value, reserved, sharedReserved };
  },
};

async function countedRows(
  sql: string,
  values: readonly unknown[] = [],
): Promise<number> {
  const result = await controlPlane.query<{ count: number }>(sql, [...values]);
  return result.rows[0]?.count ?? 0;
}

/** The pool as the billing adapter's raw reader, for spec-side composition. */
function poolReader(pool: Pool): BillingIdentityQueryClient {
  return {
    $queryRawUnsafe: async (query: string, ...values: unknown[]) => {
      const result = await pool.query<Record<string, unknown>>(query, values);
      return result.rows;
    },
  };
}

const APPLY = { waivers: [] } as const;

function redisClient(): RestoreRedisClient {
  return {
    scan: async (cursor, match, pattern, count, size) =>
      redis.scan(cursor, match, pattern, count, size),
    mget: async (keys) => redis.mget(...keys),
    get: async (key) => redis.get(key),
    set: async (key, value, mode, seconds) =>
      redis.set(key, value, mode, seconds),
    eval: async (script, numberOfKeys, ...args) =>
      Number(await redis.eval(script, numberOfKeys, ...args)),
    quit: async () => undefined,
  };
}

beforeAll(async () => {
  controlPlane = createTestPool();
  redis = createSandboxTestRedis();
  if (redis.status !== 'ready') {
    await new Promise<void>((resolve, reject) => {
      redis.once('ready', () => resolve());
      redis.once('error', reject);
    });
  }
  client = createFixturePrismaClient(testDatabaseUrl());
  store = new RestoreEvidenceCliStore({
    database: client,
    redis: redisClient(),
    redisDatabase: 14,
    sandbox: budget,
    // The spec writes rows through the pg pool, so the shared store reads
    // billing through that same pool and every test sees committed state.
    billingIdentities: new PostgresBillingIdentityReader(
      poolReader(controlPlane),
    ),
  });
});

afterAll(async () => {
  await client.close();
  redis.disconnect();
  await controlPlane.end();
});

beforeEach(async () => {
  await controlPlane.query(
    `INSERT INTO organizations (id, name, status)
     VALUES ($1, $1, 'active') ON CONFLICT DO NOTHING`,
    [ORG],
  );
  await controlPlane.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $1, 'active', now(), now()) ON CONFLICT DO NOTHING`,
    [CREATOR],
  );
  // TRUNCATE is how the billing specs reset: the append-only triggers guard
  // UPDATE and DELETE only.
  await controlPlane.query(
    `TRUNCATE usage_records, dispatch_attempts, idempotency_records,
       billing_month_closures, billing_adjustments`,
  );
  await controlPlane.query(
    `DELETE FROM sandbox_dispatch_reservations
     WHERE organization_id = $1 OR request_id LIKE 'req_sandbox_%'`,
    [ORG],
  );
  await controlPlane.query('DELETE FROM api_keys WHERE id = $1', [
    TRIAL_API_KEY_ID,
  ]);
  await controlPlane.query('DELETE FROM sandbox_allowance_overrides');
  await controlPlane.query('DELETE FROM sandbox_allowance_defaults');
  await controlPlane.query(
    `INSERT INTO sandbox_allowance_defaults (month_start, allowance)
     VALUES (DATE '2026-12-01', 5)`,
  );
  const keys = await redis.keys('aihub:v1:quota:*');
  if (keys.length > 0) await redis.del(...keys);
  allowance.value = {
    monthlyLimit: 5,
    reserved: 0,
    sharedMonthlyLimit: 500,
    sharedReserved: 0,
  };
});

async function seedUsage(): Promise<void> {
  for (const requestId of ['req_restore_1', 'req_restore_2']) {
    await controlPlane.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, service, operation, environment,
         outcome, http_status, billable_requests, metering_status, total_ms, created_at)
       VALUES ($1, $2, 'ak_restore', 'writing', 'writing.task2.grade',
               'production', 'success', 200, 1, 'not_applicable', 10, $3)`,
      [requestId, ORG, '2026-12-20T09:30:00.000Z'],
    );
    await controlPlane.query(
      `INSERT INTO dispatch_attempts (
         attempt_id, request_id, organization_id, operation, environment,
         created_at, unknown_after, outcome)
       VALUES (gen_random_uuid(), $1, $2, 'writing.task2.grade', 'production',
               $3, $3::timestamptz + interval '5 minutes', 'response_received')`,
      [requestId, ORG, '2026-12-20T09:30:00.000Z'],
    );
  }
}

async function seedIdempotency(): Promise<void> {
  for (const [key, expiresAt] of [
    ['idem-expired', '2026-12-20T10:00:00.000Z'],
    ['idem-unexpired', '2026-12-20T12:00:00.000Z'],
    ['idem\\retry', '2026-12-20T10:00:00.000Z'],
  ] as const) {
    await controlPlane.query(
      `INSERT INTO idempotency_records (
         organization_id, operation, actor_scope, idempotency_key,
         request_fingerprint, state, request_id, expires_at, created_at)
       VALUES ($1, 'writing.task2.grade', '', $2, decode(repeat('00', 32), 'hex'),
               'pending', $3, $4, '2026-12-20T09:30:00.000Z')`,
      [ORG, key, `req_${key}`, expiresAt],
    );
  }
}

/** Captures the baseline from the full state, then loses what a restore loses. */
async function captureThenRestore(
  lose: () => Promise<void>,
  seedBeforeCapture: () => Promise<void> = async () => undefined,
): Promise<RestoreBaseline> {
  await redis.set(quotaKeyForMonth(ORG, MONTH), '7', 'EX', QUOTA_TTL_SECONDS);
  await controlPlane.query(
    `INSERT INTO sandbox_dispatch_reservations
       (request_id, organization_id, month_start, pool, status, released_at)
     VALUES ('req_sandbox_kept', $1, DATE '2026-12-01', 'customer', 'reserved', NULL),
            ('req_sandbox_released', $1, DATE '2026-12-01', 'customer',
             'released', '2026-12-20T09:45:00.000Z')`,
    [ORG],
  );
  await controlPlane.query(
    `INSERT INTO sandbox_allowance_overrides (organization_id, month_start, allowance)
     VALUES ($1, DATE '2026-12-01', 2)`,
    [ORG],
  );
  await controlPlane.query(
    `INSERT INTO billing_month_closures (
       organization_id, billing_month, operation, billable_requests,
       adjustment_requests, total_requests, closed_by, actor_source)
     VALUES ($1, DATE '2026-11-01', 'writing.task2.grade', 2, 0, 2,
             'ops-alice', 'self_declared_operator')`,
    [ORG],
  );
  await controlPlane.query(
    `INSERT INTO billing_adjustments (
       id, organization_id, billing_month, operation, requests, reason,
       corrects, actor, actor_source)
     VALUES ('badj_01J8QK3M7XW2P5NRTVA9BCDEFG', $1, DATE '2026-11-01',
             'writing.task2.grade', -1, 'duplicate',
             '{"request_ids": ["req_restore_1"]}', 'ops-alice',
             'self_declared_operator')`,
    [ORG],
  );
  await seedBeforeCapture();
  const baseline = await store.readEvidence({
    from: RESTORE_POINT,
    to: CAPTURED_AT,
  });
  await lose();
  return exampleBaseline({
    restorePoint: RESTORE_POINT,
    window: { from: RESTORE_POINT, to: CAPTURED_AT },
    quota: baseline.quota,
    sandbox: baseline.sandbox,
    idempotency: baseline.idempotency,
    usage: baseline.usage,
    billing: baseline.billing,
    requests: baseline.requests,
    dispatchAttempts: baseline.dispatchAttempts,
  });
}

describe('restore:evidence over real PostgreSQL and Redis', () => {
  it('keeps a newer surviving Redis counter when Postgres is older', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query(
        'DELETE FROM usage_records WHERE organization_id = $1',
        [ORG],
      );
    });

    const lines = (await store.check(baseline, NOW)).lines.join('\n');

    expect(lines).toContain('"event":"restore_evidence_quota"');
    expect(lines).toContain('"outcome":"preserved"');
    expect(lines).not.toContain('"event":"restore_evidence_apply"');
  });

  it('detects a lost window when both stores lost the rows', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query(
        'DELETE FROM usage_records WHERE organization_id = $1',
        [ORG],
      );
      await controlPlane.query(
        'DELETE FROM dispatch_attempts WHERE organization_id = $1',
        [ORG],
      );
      // Both stores: the surviving quota counter goes too.
      await redis.del(quotaKeyForMonth(ORG, MONTH));
    });
    expect(baseline.quota).not.toEqual([]);
    expect(await redis.get(quotaKeyForMonth(ORG, MONTH))).toBeNull();

    const lines = (await store.check(baseline, NOW)).lines.join('\n');

    expect(lines).toContain('"event":"restore_evidence_usage"');
    expect(lines).toContain('"event":"restore_evidence_inventory_gap"');
    expect(lines).toContain('"kind":"dispatch"');
    // A missing counter is missing, never zero.
    expect(lines).toContain('"event":"restore_evidence_quota"');
    expect(lines).toContain('"outcome":"missing"');
  });

  it('reapplies a quota step if Redis loses its counter after apply', async () => {
    const baseline = await captureThenRestore(async () => {
      await redis.del(quotaKeyForMonth(ORG, MONTH));
    });
    const first = await store.apply(baseline, NOW, 'ops-alice', APPLY);
    expect(first.appliedSteps).toContain(`quota:${ORG}:${MONTH}`);
    expect(await redis.get(quotaKeyForMonth(ORG, MONTH))).toBe('7');

    const appliedBaseline = {
      ...baseline,
      operational: operationalEvidence(baseline, {
        appliedSteps: first.appliedSteps ?? [],
        waivers: [],
      }),
    };
    await redis.del(quotaKeyForMonth(ORG, MONTH));
    expect(
      (await store.check(appliedBaseline, NOW)).lines.join('\n'),
    ).toContain('"outcome":"missing"');

    await store.apply(appliedBaseline, NOW, 'ops-alice', APPLY);
    expect(await redis.get(quotaKeyForMonth(ORG, MONTH))).toBe('7');
    expect(
      (await store.check(appliedBaseline, NOW)).lines.join('\n'),
    ).toContain('"outcome":"preserved"');
  });

  it('reinserts a missing Sandbox reservation by request_id, idempotently', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query(
        'DELETE FROM sandbox_dispatch_reservations WHERE organization_id = $1',
        [ORG],
      );
    });

    // The first apply reinserts; the retry finds nothing missing and so
    // repeats no effect.
    expect(
      (await store.apply(baseline, NOW, 'ops-alice', APPLY)).lines.join('\n'),
    ).toContain('"outcome":"reinserted"');
    expect(
      (await store.apply(baseline, NOW, 'ops-alice', APPLY)).lines.join('\n'),
    ).toContain('"steps":0');
    const rows = await controlPlane.query<{
      request_id: string;
      status: string;
    }>(
      'SELECT request_id, status FROM sandbox_dispatch_reservations WHERE organization_id = $1 ORDER BY request_id',
      [ORG],
    );
    expect(rows.rows).toEqual([
      { request_id: 'req_sandbox_kept', status: 'reserved' },
    ]);
  });

  it('restores a missing trial reservation with its API-key identity', async () => {
    const requestId = 'req_sandbox_trial_restore';
    const baseline = await captureThenRestore(
      async () => {
        await controlPlane.query(
          'DELETE FROM sandbox_dispatch_reservations WHERE request_id = $1',
          [requestId],
        );
      },
      async () => {
        await controlPlane.query(
          `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name)
           VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1)`,
          [TRIAL_API_KEY_ID, ORG],
        );
        await controlPlane.query(
          `INSERT INTO sandbox_dispatch_reservations
             (request_id, organization_id, api_key_id, month_start, pool, status)
           VALUES ($1, $2, $3, DATE '2026-12-01', 'customer', 'reserved')`,
          [requestId, ORG, TRIAL_API_KEY_ID],
        );
      },
    );

    expect(
      baseline.sandbox.reserved.rows.find((row) => row.requestId === requestId)
        ?.apiKeyId,
    ).toBe(TRIAL_API_KEY_ID);
    const applied = await store.apply(baseline, NOW, 'ops-alice', APPLY);
    expect(applied.lines.join('\n')).toContain('"outcome":"reinserted"');
    expect(
      await controlPlane.query<{ api_key_id: string | null }>(
        'SELECT api_key_id FROM sandbox_dispatch_reservations WHERE request_id = $1',
        [requestId],
      ),
    ).toMatchObject({ rows: [{ api_key_id: TRIAL_API_KEY_ID }] });
  });

  it('stops on a same-request Sandbox row with another identity and never overwrites it', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      // The restored database holds a different reservation under the same
      // request id: another Organization owns the unit.
      await controlPlane.query(
        `UPDATE sandbox_dispatch_reservations
         SET organization_id = 'org_restore_other'
         WHERE request_id = 'req_sandbox_kept'`,
      );
    });

    const checked = (await store.check(baseline, NOW)).lines.join('\n');
    expect(checked).toContain('"kind":"reservation_conflict"');
    expect(checked).not.toContain('"kind":"missing_reservation"');

    const applied = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');
    // The conflict gets no apply step at all: nothing is inserted for it.
    expect(applied).not.toContain('"kind":"sandbox_reservation"');
    expect(applied).toContain('"stopped":false');
    // The conflicting row is never overwritten with the baseline identity.
    expect(
      await controlPlane.query(
        `SELECT organization_id, month_start::text, pool, status
         FROM sandbox_dispatch_reservations WHERE request_id = 'req_sandbox_kept'`,
      ),
    ).toMatchObject({
      rows: [
        {
          organization_id: 'org_restore_other',
          month_start: '2026-12-01',
          pool: 'customer',
          status: 'reserved',
        },
      ],
    });
  });

  it('lists a released unit the restore brought back reserved and never releases it', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query(
        `UPDATE sandbox_dispatch_reservations SET status = 'reserved', released_at = NULL
         WHERE request_id = 'req_sandbox_released'`,
      );
    });

    const check = (await store.check(baseline, NOW)).lines.join('\n');
    expect(check).toContain('"kind":"resurrected_released"');
    const applied = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');
    // Never released automatically: the operator is told to review it.
    expect(applied).toContain('"kind":"resurrected_released"');
    expect(
      await controlPlane.query(
        `SELECT status FROM sandbox_dispatch_reservations WHERE request_id = 'req_sandbox_released'`,
      ),
    ).toMatchObject({ rows: [{ status: 'reserved' }] });
  });

  it('reports a conflicting allowance limit instead of overwriting it', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query(
        `UPDATE sandbox_allowance_overrides SET allowance = 1 WHERE organization_id = $1`,
        [ORG],
      );
    });

    expect((await store.check(baseline, NOW)).lines.join('\n')).toContain(
      '"kind":"allowance_conflict"',
    );
  });

  it('fails only an expired pending idempotency row and leaves an unexpired one', async () => {
    await seedIdempotency();
    const baseline = await captureThenRestore(async () => undefined);

    const applied = await store.apply(baseline, NOW, 'ops-alice', APPLY);

    const rows = await controlPlane.query<{
      idempotency_key: string;
      state: string;
    }>(
      `SELECT idempotency_key, state FROM idempotency_records
       WHERE organization_id = $1 ORDER BY idempotency_key`,
      [ORG],
    );
    expect(rows.rows).toEqual(
      expect.arrayContaining([
        { idempotency_key: 'idem-expired', state: 'failed' },
        { idempotency_key: 'idem-unexpired', state: 'pending' },
        { idempotency_key: 'idem\\retry', state: 'failed' },
      ]),
    );
    expect(rows.rows).toHaveLength(3);
    const checked = (
      await store.check(
        {
          ...baseline,
          operational: operationalEvidence(baseline, {
            appliedSteps: applied.appliedSteps ?? [],
            waivers: [],
          }),
        },
        NOW,
      )
    ).lines.join('\n');
    expect(checked).not.toContain('"outcome":"state_changed"');
    expect(checked).toContain('"outcome":"unexpired_pending"');
  });

  it('leaves a pending idempotency row alone when its expiry changed', async () => {
    await seedIdempotency();
    const baseline = await captureThenRestore(async () => undefined);
    // The restored row is pending with another expiry: its evidence changed,
    // so it is unknown, never marked failed or settled.
    await controlPlane.query(
      `UPDATE idempotency_records
       SET expires_at = expires_at + interval '1 hour'
       WHERE idempotency_key = 'idem-expired'`,
    );

    const lines = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');

    expect(lines).toContain('"expiry_conflict":true');
    expect(
      await controlPlane.query<{ state: string }>(
        `SELECT state FROM idempotency_records WHERE idempotency_key = 'idem-expired'`,
      ),
    ).toMatchObject({ rows: [{ state: 'pending' }] });
  });

  it('reinserts a closure and an adjustment made after the snapshot under the billing lock', async () => {
    await seedUsage();
    await redis.set(quotaKeyForMonth(ORG, MONTH), '7', 'EX', QUOTA_TTL_SECONDS);
    // The restore point is the state with no billing rows: a closure and an
    // adjustment are committed only after it.
    await controlPlane.query('TRUNCATE billing_month_closures');
    await controlPlane.query('TRUNCATE billing_adjustments');
    const insertRows = async () => {
      await controlPlane.query(
        `INSERT INTO billing_month_closures (
           organization_id, billing_month, operation, billable_requests,
           adjustment_requests, total_requests, closed_by, actor_source)
         VALUES ($1, DATE '2026-11-01', 'writing.task2.grade', 2, 0, 2,
                 'ops-alice', 'self_declared_operator')`,
        [ORG],
      );
      await controlPlane.query(
        `INSERT INTO billing_adjustments (
           id, organization_id, billing_month, operation, requests, reason,
           corrects, actor, actor_source)
         VALUES ('badj_01J8QK3M7XW2P5NRTVA9BCDEFG', $1, DATE '2026-11-01',
                 'writing.task2.grade', -1, 'duplicate',
                 '{"request_ids": ["req_restore_1"]}', 'ops-alice',
                 'self_declared_operator')`,
        [ORG],
      );
    };
    await insertRows();
    // The baseline is captured before the restore, so it holds both rows.
    const captured = await store.readEvidence({
      from: RESTORE_POINT,
      to: CAPTURED_AT,
    });
    expect(captured.billing.closures).toHaveLength(1);
    expect(captured.billing.adjustments).toHaveLength(1);
    const baseline = exampleBaseline({
      restorePoint: RESTORE_POINT,
      window: { from: RESTORE_POINT, to: CAPTURED_AT },
      quota: captured.quota,
      sandbox: captured.sandbox,
      idempotency: captured.idempotency,
      usage: captured.usage,
      billing: captured.billing,
      requests: captured.requests,
      dispatchAttempts: captured.dispatchAttempts,
    });
    // The restore rolls the database back to the restore point: both rows are
    // gone, as if they had never been written.
    await controlPlane.query('TRUNCATE billing_month_closures');
    await controlPlane.query('TRUNCATE billing_adjustments');

    const lines = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');

    expect(lines).toContain('"kind":"billing_closure"');
    expect(lines).toContain('"kind":"billing_adjustment"');
    expect(
      await controlPlane.query(
        'SELECT total_requests FROM billing_month_closures WHERE organization_id = $1',
        [ORG],
      ),
    ).toMatchObject({ rows: [{ total_requests: 2 }] });
    expect(
      await controlPlane.query(
        'SELECT requests FROM billing_adjustments WHERE organization_id = $1',
        [ORG],
      ),
    ).toMatchObject({ rows: [{ requests: -1 }] });
  });

  it('refuses to reinsert a closure when the month was closed again differently', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query('TRUNCATE billing_month_closures');
      await controlPlane.query(
        `INSERT INTO billing_month_closures (
           organization_id, billing_month, operation, billable_requests,
           adjustment_requests, total_requests, closed_by, actor_source)
         VALUES ($1, DATE '2026-11-01', 'writing.task2.grade', 9, 0, 9,
                 'ops-bob', 'self_declared_operator')`,
        [ORG],
      );
    });

    const lines = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');

    // A month closed again differently is a stop, not a completed step: the
    // apply reports the conflict as unresolved and retryable.
    expect(lines).toContain('"event":"restore_evidence_apply_conflict"');
    expect(lines).toContain('"status":"unknown"');
    expect(lines).toContain('"stopped":true');
    expect(
      await controlPlane.query(
        'SELECT total_requests FROM billing_month_closures WHERE organization_id = $1',
        [ORG],
      ),
    ).toMatchObject({ rows: [{ total_requests: 9 }] });
  });

  it('refuses to reinsert a closure whose existing row has another closed_at', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      // The same identity and every count, but a different close timestamp:
      // the month was closed differently, which is a conflict, not present.
      // The table is append-only, so the row is rebuilt rather than updated.
      const row = (
        await controlPlane.query<{
          organization_id: string;
          billing_month: Date;
          operation: string;
          billable_requests: number;
          adjustment_requests: number;
          total_requests: number;
          closed_by: string;
          actor_source: string;
          closed_at: Date;
        }>('SELECT * FROM billing_month_closures')
      ).rows[0];
      if (row === undefined) throw new Error('the closure was not found');
      await controlPlane.query('TRUNCATE billing_month_closures');
      await controlPlane.query(
        `INSERT INTO billing_month_closures (
           organization_id, billing_month, operation, billable_requests,
           adjustment_requests, total_requests, closed_by, actor_source,
           closed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz + interval '1 hour')`,
        [
          row.organization_id,
          row.billing_month,
          row.operation,
          row.billable_requests,
          row.adjustment_requests,
          row.total_requests,
          row.closed_by,
          row.actor_source,
          row.closed_at,
        ],
      );
    });

    const lines = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');

    expect(lines).toContain('"event":"restore_evidence_apply_conflict"');
    expect(lines).toContain('"stopped":true');
  });

  it('stops later kinds after a failure and reports what succeeded', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query('TRUNCATE billing_month_closures');
      await controlPlane.query(
        'DELETE FROM sandbox_dispatch_reservations WHERE organization_id = $1',
        [ORG],
      );
    });
    // A deliberate delegate, not Object.create: a prototype chain would make
    // the forwarded call resolve to this wrapper again and recurse.
    const brokenDatabase = {
      $queryRawUnsafe: async (sql: string, ...values: unknown[]) =>
        // Only the Sandbox reinsert fails: the read phase above ran on the
        // healthy client, so the report proves what succeeded before it.
        sql.includes('INSERT INTO sandbox_dispatch_reservations')
          ? Promise.reject(new Error('connection lost'))
          : client.$queryRawUnsafe(sql, ...values),
      $executeRawUnsafe: (sql: string, ...values: unknown[]) =>
        client.$executeRawUnsafe(sql, ...values),
      $transaction: (...args: Parameters<typeof client.$transaction>) =>
        client.$transaction(...args),
    };
    const failing = new RestoreEvidenceCliStore({
      database: brokenDatabase as never,
      redis: redisClient(),
      redisDatabase: 14,
      sandbox: budget,
      billingIdentities: new PostgresBillingIdentityReader(client),
    });

    const lines = (
      await failing.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');

    expect(lines).toContain('"event":"restore_evidence_apply_failed"');
    expect(lines).toContain('"event":"restore_evidence_apply_skipped"');
    expect(lines).toContain('"stopped":true');
  });

  it('reports a pending row completed after the snapshot as unknown and preserves its replay', async () => {
    await seedIdempotency();
    const baseline = await captureThenRestore(async () => {
      // The provider result landed after the snapshot: the row is completed.
      await controlPlane.query(
        `UPDATE idempotency_records
         SET state = 'completed', response_status = 200,
             response_body = '{"result":"graded"}'::jsonb, completed_at = now()
         WHERE idempotency_key = 'idem-unexpired'`,
      );
    });

    const checked = (await store.check(baseline, NOW)).lines.join('\n');
    expect(checked).toContain('"outcome":"completed_after_snapshot"');
    expect(checked).toContain('"provider_completion_after_snapshot":true');
    expect(checked).toContain('"response_recreated":false');

    await store.apply(baseline, NOW, 'ops-alice', APPLY);
    expect(
      await controlPlane.query(
        `SELECT state, response_status FROM idempotency_records
         WHERE idempotency_key = 'idem-unexpired'`,
      ),
    ).toMatchObject({ rows: [{ state: 'completed', response_status: 200 }] });
  });

  it('keeps same-key missing, failed and completed rows honest', async () => {
    await seedIdempotency();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query(
        `DELETE FROM idempotency_records WHERE idempotency_key = 'idem-expired'`,
      );
      await controlPlane.query(
        `UPDATE idempotency_records SET state = 'failed'
         WHERE idempotency_key = 'idem-unexpired'`,
      );
    });

    const checked = (await store.check(baseline, NOW)).lines.join('\n');
    // A missing row is unknown: a retry may dispatch again, so it is reported
    // by its hash, never recreated from it.
    expect(checked).toContain('"outcome":"missing"');
    await store.apply(baseline, NOW, 'ops-alice', APPLY);
    expect(
      await controlPlane.query(
        `SELECT state FROM idempotency_records
         WHERE idempotency_key = 'idem-unexpired'`,
      ),
    ).toMatchObject({ rows: [{ state: 'failed' }] });
    // The missing row is not recreated from a hash alone.
    expect(
      await controlPlane.query(
        `SELECT count(*)::int AS count FROM idempotency_records
         WHERE idempotency_key = 'idem-expired'`,
      ),
    ).toMatchObject({ rows: [{ count: 0 }] });
  });

  it('reuses a released Sandbox row for baseline-reserved evidence without auto-releasing a resurrected unit', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query(
        `UPDATE sandbox_dispatch_reservations
         SET status = 'released', released_at = now()
         WHERE request_id = 'req_sandbox_kept'`,
      );
      await controlPlane.query(
        `UPDATE sandbox_dispatch_reservations
         SET status = 'reserved', released_at = NULL
         WHERE request_id = 'req_sandbox_released'`,
      );
    });

    const checked = (await store.check(baseline, NOW)).lines.join('\n');
    // The baseline reserved unit now reads released: reported, not called gone.
    expect(checked).toContain('"kind":"released_after_reserved"');
    expect(checked).toContain('"kind":"resurrected_released"');

    await store.apply(baseline, NOW, 'ops-alice', APPLY);
    expect(
      await controlPlane.query(
        `SELECT request_id, status FROM sandbox_dispatch_reservations
         WHERE request_id IN ('req_sandbox_kept', 'req_sandbox_released')
         ORDER BY request_id`,
      ),
    ).toMatchObject({
      rows: [
        { request_id: 'req_sandbox_kept', status: 'released' },
        { request_id: 'req_sandbox_released', status: 'reserved' },
      ],
    });
  });

  it('proves a restored snapshot taken before a closure and an adjustment', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      await controlPlane.query('TRUNCATE billing_month_closures');
      await controlPlane.query('TRUNCATE billing_adjustments');
    });

    const comparison = compareBillingAgainstBaseline(baseline, {
      closures: [],
      adjustments: [],
    });
    expect(comparison.missing.map((row) => row.kind)).toEqual([
      'closure',
      'adjustment',
    ]);
    const lines = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');
    // Repeated AI execution and duplicate customer collection are different:
    // reinserting the adjustment id makes a second collection impossible.
    expect(lines).toContain('"kind":"billing_adjustment"');
    expect(
      await controlPlane.query(
        `SELECT requests FROM billing_adjustments
         WHERE id = 'badj_01J8QK3M7XW2P5NRTVA9BCDEFG'`,
      ),
    ).toMatchObject({ rows: [{ requests: -1 }] });
  });

  it('does not replenish spent Sandbox units at the Organization and shared 500 limits', async () => {
    // The Organization is at its own limit and the environment is at the
    // shared 500, with one dispatched failure and one dispatched timeout.
    allowance.value = {
      monthlyLimit: 10,
      reserved: 0,
      sharedMonthlyLimit: 500,
      sharedReserved: 0,
    };
    await controlPlane.query(
      `INSERT INTO sandbox_dispatch_reservations
         (request_id, organization_id, month_start, pool, status)
       SELECT 'req_spent_' || n, $1, DATE '2026-12-01', 'customer', 'reserved'
       FROM generate_series(1, 10) AS n`,
      [ORG],
    );
    await controlPlane.query(
      `INSERT INTO sandbox_dispatch_reservations
         (request_id, organization_id, month_start, pool, status)
       SELECT 'req_shared_' || n, 'org_shared_' || n, DATE '2026-12-01',
              'customer', 'reserved'
       FROM generate_series(1, 490) AS n`,
    );
    await controlPlane.query(
      `INSERT INTO dispatch_attempts (
         attempt_id, request_id, organization_id, operation, environment,
         created_at, unknown_after, outcome)
       VALUES (gen_random_uuid(), 'req_spent_1', $1, 'writing.task2.grade',
               'production', '2026-12-20T09:20:00.000Z',
               '2026-12-20T09:30:00.000Z', 'outcome_unknown'),
              (gen_random_uuid(), 'req_spent_2', $1, 'writing.task2.grade',
               'production', '2026-12-20T09:20:00.000Z',
               '2026-12-20T09:30:00.000Z', 'outcome_unknown')`,
      [ORG],
    );

    const captured = await store.readEvidence({
      from: RESTORE_POINT,
      to: CAPTURED_AT,
    });
    const baseline = exampleBaseline({
      restorePoint: RESTORE_POINT,
      window: { from: RESTORE_POINT, to: CAPTURED_AT },
      sandbox: captured.sandbox,
    });
    // The capture records the effective limits and the consumed counts.
    expect(captured.sandbox.allowance.effective).toContainEqual(
      expect.objectContaining({
        organizationId: ORG,
        monthlyLimit: 10,
        reserved: 10,
        sharedMonthlyLimit: 500,
        sharedReserved: 500,
      }),
    );

    // The restore returns an older database: two spent units are gone, so
    // admission would see 8 and 498 free without the baseline.
    await controlPlane.query(
      `DELETE FROM sandbox_dispatch_reservations
       WHERE request_id IN ('req_spent_1', 'req_spent_2')`,
    );
    expect(
      (await budget.allowanceFor(ORG, new Date('2026-12-01T00:00:00.000Z')))
        ?.reserved,
    ).toBe(8);
    const checked = (await store.check(baseline, NOW)).lines.join('\n');
    expect(checked).toContain('"kind":"missing_reservation"');

    await store.apply(baseline, NOW, 'ops-alice', APPLY);
    expect(
      await controlPlane.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM sandbox_dispatch_reservations
         WHERE request_id IN ('req_spent_1', 'req_spent_2')
           AND status = 'reserved'`,
      ),
    ).toMatchObject({ rows: [{ count: 2 }] });
    expect(
      (await budget.allowanceFor(ORG, new Date('2026-12-01T00:00:00.000Z')))
        ?.reserved,
    ).toBe(10);
  });

  it('stops on an existing adjustment ID that holds different values', async () => {
    await seedUsage();
    const baseline = await captureThenRestore(async () => {
      // The restored database holds another adjustment under the same ID:
      // the append-only table cannot be updated, so it is replaced.
      await controlPlane.query('TRUNCATE billing_adjustments');
      await controlPlane.query(
        `INSERT INTO billing_adjustments (
           id, organization_id, billing_month, operation, requests, reason,
           corrects, actor, actor_source)
         VALUES ('badj_01J8QK3M7XW2P5NRTVA9BCDEFG', $1, DATE '2026-11-01',
                 'writing.task2.grade', -2, 'different reason',
                 '{"request_ids": ["req_restore_1"]}', 'ops-bob',
                 'self_declared_operator')`,
        [ORG],
      );
    });
    const lines = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');
    // A reused ID with another value is a conflict, never already present.
    expect(lines).toContain('"event":"restore_evidence_apply_conflict"');
    expect(lines).toContain('"kind":"billing_adjustment"');
    expect(
      await controlPlane.query(
        `SELECT requests FROM billing_adjustments WHERE id = 'badj_01J8QK3M7XW2P5NRTVA9BCDEFG'`,
      ),
    ).toMatchObject({ rows: [{ requests: -2 }] });
  });

  it('reinserts a missing closure operation while another one in the month survives', async () => {
    await seedUsage();
    await controlPlane.query(
      `INSERT INTO billing_month_closures (
         organization_id, billing_month, operation, billable_requests,
         adjustment_requests, total_requests, closed_by, actor_source)
       VALUES ($1, DATE '2026-11-01', 'writing.task1.grade', 1, 0, 1,
               'ops-alice', 'self_declared_operator')`,
      [ORG],
    );
    const baseline = await captureThenRestore(async () => {
      // The restored database kept only the other operation's closure: the
      // append-only table cannot be deleted from, so it is rebuilt.
      const surviving = (
        await controlPlane.query<{
          billable_requests: number;
          adjustment_requests: number;
          total_requests: number;
          closed_by: string;
          actor_source: string;
          closed_at: Date;
        }>(
          `SELECT billable_requests, adjustment_requests, total_requests,
                  closed_by, actor_source, closed_at
           FROM billing_month_closures WHERE operation = 'writing.task1.grade'`,
        )
      ).rows[0];
      if (surviving === undefined) {
        throw new Error('the surviving closure was not found');
      }
      await controlPlane.query('TRUNCATE billing_month_closures');
      await controlPlane.query(
        `INSERT INTO billing_month_closures (
           organization_id, billing_month, operation, billable_requests,
           adjustment_requests, total_requests, closed_by, actor_source,
           closed_at)
         VALUES ($1, DATE '2026-11-01', 'writing.task1.grade', $2, $3, $4, $5, $6, $7)`,
        [
          ORG,
          surviving.billable_requests,
          surviving.adjustment_requests,
          surviving.total_requests,
          surviving.closed_by,
          surviving.actor_source,
          surviving.closed_at,
        ],
      );
    });
    const lines = (
      await store.apply(baseline, NOW, 'ops-alice', APPLY)
    ).lines.join('\n');
    expect(lines).toContain('"kind":"billing_closure"');
    expect(
      await controlPlane.query(
        `SELECT operation FROM billing_month_closures
         WHERE organization_id = $1 ORDER BY operation`,
        [ORG],
      ),
    ).toMatchObject({
      rows: [
        { operation: 'writing.task1.grade' },
        { operation: 'writing.task2.grade' },
      ],
    });
  });
});
