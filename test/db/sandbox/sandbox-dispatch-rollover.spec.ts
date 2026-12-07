import { PostgresSandboxDispatchBudget } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import {
  createSandboxTestPool,
  sandboxTestDatabaseUrl,
} from '../shared/database';
import { createPostgresSandboxDispatchBudgetClient } from '../shared/fixtures/postgres-sandbox-dispatch-budget.fixture-client';
import { sandboxBudgetFixture } from '../shared/fixtures/sandbox-budget.fixture';

const ORGANIZATION_ID = 'org_rollover';
const SUBMITTED_AT = new Date('2026-09-30T23:59:00.000Z');
const DISPATCHED_AT = new Date('2026-10-01T00:01:00.000Z');

let pool: ReturnType<typeof createSandboxTestPool>;
let budget: PostgresSandboxDispatchBudget;
let now: Date;

beforeAll(() => {
  pool = createSandboxTestPool();
  budget = sandboxBudgetFixture(
    createPostgresSandboxDispatchBudgetClient(sandboxTestDatabaseUrl()),
    () => now,
  );
});

beforeEach(async () => {
  now = SUBMITTED_AT;
  await pool.query('TRUNCATE sandbox_dispatch_reservations');
  await pool.query(
    `INSERT INTO organizations (id, name, entitlements) SELECT id, 'Standing fixture', ARRAY['sandbox_standing'] FROM unnest($1::text[]) AS id ON CONFLICT (id) DO UPDATE SET entitlements = EXCLUDED.entitlements`,
    [['org_rollover']],
  );
  await pool.query('TRUNCATE sandbox_allowance_overrides');
  await pool.query('TRUNCATE sandbox_allowance_defaults');
  await pool.query(
    `INSERT INTO sandbox_allowance_defaults (month_start, allowance)
     VALUES (DATE '2026-09-01', 5)`,
  );
});

afterAll(async () => {
  await budget.onModuleDestroy();
  await pool.end();
});

it('refuses a held job under a zero dispatch-month override and durably releases its old unit', async () => {
  const reservation = { organizationId: ORGANIZATION_ID, requestId: 'job' };
  await expect(budget.reserve(reservation)).resolves.toBe(true);
  await pool.query(
    `INSERT INTO sandbox_allowance_overrides (organization_id, month_start, allowance)
     VALUES ($1, DATE '2026-10-01', 0)`,
    [ORGANIZATION_ID],
  );
  now = DISPATCHED_AT;

  await expect(budget.reserve(reservation)).resolves.toBe(false);
  await expect(
    pool.query(
      'SELECT status, released_at FROM sandbox_dispatch_reservations WHERE request_id = $1',
      ['job'],
    ),
  ).resolves.toMatchObject({
    rows: [{ status: 'released', released_at: DISPATCHED_AT }],
  });
  await expect(budget.reserve(reservation)).resolves.toBe(false);
});

it('moves one held unit into the dispatch month and reuses it on repeated admission', async () => {
  const reservation = { organizationId: ORGANIZATION_ID, requestId: 'job' };
  await expect(budget.reserve(reservation)).resolves.toBe(true);
  await expect(budget.reserve(reservation)).resolves.toBe(true);
  expect((await budget.allowanceFor(ORGANIZATION_ID))?.reserved).toBe(1);
  now = DISPATCHED_AT;
  const other = sandboxBudgetFixture(
    createPostgresSandboxDispatchBudgetClient(sandboxTestDatabaseUrl()),
    () => now,
  );
  try {
    await expect(
      Promise.all([budget.reserve(reservation), other.reserve(reservation)]),
    ).resolves.toEqual([true, true]);
    await expect(
      pool.query(
        `SELECT request_id, month_start::text, status
         FROM sandbox_dispatch_reservations`,
      ),
    ).resolves.toMatchObject({
      rows: [
        { request_id: 'job', month_start: '2026-10-01', status: 'reserved' },
      ],
    });
    expect((await budget.allowanceFor(ORGANIZATION_ID))?.reserved).toBe(1);
    now = SUBMITTED_AT;
    expect((await budget.allowanceFor(ORGANIZATION_ID))?.reserved).toBe(0);
    await expect(budget.reserve(reservation)).resolves.toBe(false);
  } finally {
    await other.onModuleDestroy();
  }
});

it('commits release of the old unit before reporting a missing dispatch-month policy', async () => {
  const reservation = { organizationId: ORGANIZATION_ID, requestId: 'job' };
  await budget.reserve(reservation);
  await pool.query('TRUNCATE sandbox_allowance_defaults');
  now = DISPATCHED_AT;

  await expect(budget.reserve(reservation)).rejects.toMatchObject({
    code: 'INTERNAL_ERROR',
    message: 'Sandbox allowance policy is unavailable',
  });
  await expect(
    pool.query(
      'SELECT status, released_at FROM sandbox_dispatch_reservations WHERE request_id = $1',
      ['job'],
    ),
  ).resolves.toMatchObject({
    rows: [{ status: 'released', released_at: DISPATCHED_AT }],
  });
  await expect(budget.reserve(reservation)).resolves.toBe(false);
});

it('refuses a held job when the dispatch-month shared ceiling is already exhausted', async () => {
  const reservation = { organizationId: ORGANIZATION_ID, requestId: 'job' };
  await budget.reserve(reservation);
  await pool.query(
    `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start)
     SELECT 'seed-' || n, 'org_other', DATE '2026-10-01'
     FROM generate_series(1, 500) AS n`,
  );
  now = DISPATCHED_AT;

  await expect(budget.reserve(reservation)).resolves.toBe(false);
  expect((await budget.allowanceFor(ORGANIZATION_ID))?.sharedReserved).toBe(
    500,
  );
  now = SUBMITTED_AT;
  expect((await budget.allowanceFor(ORGANIZATION_ID))?.reserved).toBe(0);
});

it.each(['organization', 'shared'])(
  'admits only one rollover contender for the last %s unit across clients',
  async (ceiling) => {
    const first = { organizationId: ORGANIZATION_ID, requestId: 'first' };
    const second = { organizationId: ORGANIZATION_ID, requestId: 'second' };
    await budget.reserve(first);
    await budget.reserve(second);
    if (ceiling === 'organization') {
      await pool.query(
        `INSERT INTO sandbox_allowance_overrides (organization_id, month_start, allowance)
         VALUES ($1, DATE '2026-10-01', 1)`,
        [ORGANIZATION_ID],
      );
    } else {
      await pool.query(
        `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start)
         SELECT 'seed-' || n, 'org_other', DATE '2026-10-01'
         FROM generate_series(1, 499) AS n`,
      );
    }
    now = DISPATCHED_AT;
    const other = sandboxBudgetFixture(
      createPostgresSandboxDispatchBudgetClient(sandboxTestDatabaseUrl()),
      () => now,
    );
    try {
      const results = await Promise.all([
        budget.reserve(first),
        other.reserve(second),
      ]);
      expect(results.sort()).toEqual([false, true]);
      expect((await budget.allowanceFor(ORGANIZATION_ID))?.reserved).toBe(1);
      await expect(
        pool.query(
          `SELECT status, count(*)::int AS count FROM sandbox_dispatch_reservations
           WHERE organization_id = $1 GROUP BY status ORDER BY status`,
          [ORGANIZATION_ID],
        ),
      ).resolves.toMatchObject({
        rows: [
          { status: 'released', count: 1 },
          { status: 'reserved', count: 1 },
        ],
      });
      now = SUBMITTED_AT;
      expect((await budget.allowanceFor(ORGANIZATION_ID))?.reserved).toBe(0);
    } finally {
      await other.onModuleDestroy();
    }
  },
);

it('moves a trial reservation without charging its lifetime key twice', async () => {
  const client = createPostgresSandboxDispatchBudgetClient(
    sandboxTestDatabaseUrl(),
  );
  const oldBudget = sandboxBudgetFixture(client, () => SUBMITTED_AT, {
    organizationId: ORGANIZATION_ID,
    approvedMonth: '2026-09',
  });
  const nextBudget = sandboxBudgetFixture(client, () => DISPATCHED_AT, {
    organizationId: ORGANIZATION_ID,
    approvedMonth: '2026-10',
  });
  const reservation = { organizationId: ORGANIZATION_ID, apiKeyId: 'ak_trial' };
  try {
    await oldBudget.reserve({ ...reservation, requestId: 'spent' });
    await oldBudget.reserve({ ...reservation, requestId: 'queued' });
    await expect(
      nextBudget.reserve({ ...reservation, requestId: 'queued' }),
    ).resolves.toBe(true);
    await expect(
      nextBudget.reserve({ ...reservation, requestId: 'third' }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect((await nextBudget.allowanceFor(ORGANIZATION_ID))?.reserved).toBe(1);
  } finally {
    await client.close();
  }
});

it.each(['expired approval', 'missing key'])(
  'releases a held trial unit atomically on rollover refusal with %s',
  async (refusal) => {
    const client = createPostgresSandboxDispatchBudgetClient(
      sandboxTestDatabaseUrl(),
    );
    const prior = sandboxBudgetFixture(client, () => SUBMITTED_AT, {
      organizationId: ORGANIZATION_ID,
      approvedMonth: '2026-09',
    });
    const current = sandboxBudgetFixture(client, () => DISPATCHED_AT, {
      organizationId: ORGANIZATION_ID,
      approvedMonth: refusal === 'expired approval' ? '2026-09' : '2026-10',
    });
    const reservation = {
      organizationId: ORGANIZATION_ID,
      requestId: 'trial-job',
    };
    try {
      await prior.reserve({ ...reservation, apiKeyId: 'ak_trial' });
      await expect(
        current.reserve({
          ...reservation,
          ...(refusal === 'missing key' ? {} : { apiKeyId: 'ak_trial' }),
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        pool.query(
          'SELECT status, released_at FROM sandbox_dispatch_reservations WHERE request_id = $1',
          [reservation.requestId],
        ),
      ).resolves.toMatchObject({
        rows: [{ status: 'released', released_at: DISPATCHED_AT }],
      });
    } finally {
      await client.close();
    }
  },
);
