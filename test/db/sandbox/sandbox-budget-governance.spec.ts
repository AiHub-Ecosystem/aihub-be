import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ulid } from 'ulid';

import {
  PostgresSandboxDispatchBudget,
  type SandboxDispatchBudgetConfiguration,
} from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { selectSandboxOrganizationPolicyReader } from '@/modules/gateway/gateway-sandbox-budget.module';
import { organizationPolicyReaderHolder } from '../../support/gateway/sandbox-budget.spec-support';
import {
  createSandboxTestPool,
  createTestPool,
  sandboxTestDatabaseUrl,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const SEPTEMBER = new Date('2026-09-30T23:59:00Z');
const OCTOBER = new Date('2026-10-01T00:01:00Z');
const ORGANIZATIONS = ['org_443_a', 'org_443_b', 'org_443_c'] as const;
const OTHER = 'org_443_other';
const STANDING = 'org_443_standing';
const CREATOR = `usr_${ulid()}`;
const OTHER_CREATOR = `usr_${ulid()}`;

const sandbox = createSandboxTestPool();
const controlPlane = createTestPool();
const reader = createFixturePrismaClient(testDatabaseUrl());
const writer = createFixturePrismaClient(testDatabaseUrl());
const budgets: PostgresSandboxDispatchBudget[] = [];
let now = SEPTEMBER;

function staleReader(entitlements: readonly string[]) {
  return {
    $queryRaw: async () => [
      {
        createdByUserAccountId: CREATOR,
        entitlements: [...entitlements],
        siblingOrganizationIds: [...ORGANIZATIONS],
        readFromStandby: true,
      },
    ],
  } as unknown as typeof reader;
}

function openBudget(configuration: SandboxDispatchBudgetConfiguration = {}) {
  const budget = new PostgresSandboxDispatchBudget(
    createFixturePrismaClient(sandboxTestDatabaseUrl()),
    () => now,
    undefined,
    { organizationPolicyReader: reader, ...configuration },
  );
  budgets.push(budget);
  return budget;
}

function openSelectorBudget(
  staleEntitlements: readonly string[],
  configuration: SandboxDispatchBudgetConfiguration = {},
) {
  return new PostgresSandboxDispatchBudget(
    createFixturePrismaClient(sandboxTestDatabaseUrl()),
    () => now,
    undefined,
    {
      ...configuration,
      organizationPolicyReader: selectSandboxOrganizationPolicyReader(
        'production',
        organizationPolicyReaderHolder(writer),
        organizationPolicyReaderHolder(staleReader(staleEntitlements)),
      ),
    },
  );
}

beforeEach(async () => {
  now = SEPTEMBER;
  await sandbox.query(
    'TRUNCATE sandbox_dispatch_reservations, sandbox_allowance_overrides, sandbox_allowance_defaults',
  );
  await sandbox.query(
    `INSERT INTO sandbox_allowance_defaults (month_start, allowance)
     VALUES (DATE '2026-09-01', 5)`,
  );
  await controlPlane.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     SELECT id, lower(right(id, 20)), 'active', now(), now() FROM unnest($1::text[]) AS id
     ON CONFLICT (id) DO UPDATE SET status = 'active'`,
    [[CREATOR, OTHER_CREATOR]],
  );
  await controlPlane.query(
    `INSERT INTO organizations (id, name, created_by_user_account_id, entitlements)
     SELECT id, 'Budget fixture', $2, ARRAY[]::text[] FROM unnest($1::text[]) AS id
     ON CONFLICT (id) DO UPDATE SET entitlements = EXCLUDED.entitlements, created_by_user_account_id = EXCLUDED.created_by_user_account_id`,
    [ORGANIZATIONS, CREATOR],
  );
  await controlPlane.query(
    `INSERT INTO organizations (id, name, created_by_user_account_id, entitlements)
     VALUES ($1, 'Other customer', $2, ARRAY[]::text[]),
            ($3, 'Operator standing', NULL, ARRAY['sandbox_standing'])
     ON CONFLICT (id) DO UPDATE SET entitlements = EXCLUDED.entitlements`,
    [OTHER, OTHER_CREATOR, STANDING],
  );
});

afterEach(async () => {
  await Promise.all(
    budgets.splice(0).map((budget) => budget.onModuleDestroy()),
  );
});

afterAll(async () => {
  await reader.close();
  await writer.close();
  await Promise.all([sandbox.end(), controlPlane.end()]);
});

it('uses the writer grant while the read client still holds the prior snapshot', async () => {
  const budget = openSelectorBudget([]);
  budgets.push(budget);
  const organizationId = ORGANIZATIONS[0];
  await sandbox.query(
    `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start, pool)
     SELECT 'seed-' || n, 'org_unrelated', DATE '2026-09-01', 'customer' FROM generate_series(1, 400) AS n`,
  );
  await sandbox.query(
    `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start, pool)
     SELECT 'sibling-' || n, $1, DATE '2026-09-01', 'customer' FROM generate_series(1, 5) AS n`,
    [ORGANIZATIONS[1]],
  );
  await controlPlane.query(
    "UPDATE organizations SET entitlements = ARRAY['sandbox_standing'] WHERE id = $1",
    [organizationId],
  );

  await expect(
    budget.reserve({ organizationId, requestId: 'writer-grant' }),
  ).resolves.toBe(true);
  const granted = await sandbox.query(
    'SELECT pool FROM sandbox_dispatch_reservations WHERE request_id = $1',
    ['writer-grant'],
  );
  expect(granted.rows).toEqual([{ pool: 'standing' }]);

  await sandbox.query(
    `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start, pool)
     SELECT 'shared-seed-' || n, 'org_unrelated', DATE '2026-09-01', 'customer' FROM generate_series(1, 94) AS n`,
  );
  await expect(
    budget.reserve({ organizationId, requestId: 'writer-grant-shared-limit' }),
  ).resolves.toBe(false);
  const sharedLimited = await sandbox.query(
    'SELECT pool FROM sandbox_dispatch_reservations WHERE request_id = $1',
    ['writer-grant-shared-limit'],
  );
  expect(sharedLimited.rows).toEqual([]);

  await controlPlane.query(
    'UPDATE organizations SET entitlements = ARRAY[]::text[] WHERE id = $1',
    [organizationId],
  );
  const revoked = openSelectorBudget(['sandbox_standing'], {
    accountMonthlyLimit: 5,
  });
  budgets.push(revoked);
  await expect(
    revoked.reserve({ organizationId, requestId: 'writer-revoke' }),
  ).resolves.toBe(false);
  const afterRevoke = await sandbox.query(
    'SELECT pool FROM sandbox_dispatch_reservations WHERE request_id = $1',
    ['writer-revoke'],
  );
  expect(afterRevoke.rows).toEqual([]);
});

it('caps one creator at ten across three Organizations and independent database clients', async () => {
  const first = openBudget();
  const second = openBudget();
  const attempts = await Promise.all(
    ORGANIZATIONS.flatMap((organizationId) =>
      Array.from({ length: 5 }, (_, n) =>
        (n % 2 === 0 ? first : second).reserve({
          organizationId,
          requestId: `${organizationId}-${n}`,
        }),
      ),
    ),
  );
  expect(attempts.filter(Boolean)).toHaveLength(10);
  const held = await sandbox.query<{
    request_id: string;
    organization_id: string;
  }>(
    'SELECT request_id, organization_id FROM sandbox_dispatch_reservations LIMIT 1',
  );
  const reservation = held.rows[0];
  if (reservation === undefined) throw new Error('expected a reservation');
  await expect(
    first.reserve({
      organizationId: reservation.organization_id,
      requestId: reservation.request_id,
    }),
  ).resolves.toBe(true);
  await first.release(reservation.organization_id, reservation.request_id);
  await expect(
    second.reserve({
      organizationId: reservation.organization_id,
      requestId: 'after-release',
    }),
  ).resolves.toBe(true);
  await expect(
    second.reserve({ organizationId: OTHER, requestId: 'unrelated' }),
  ).resolves.toBe(true);
});

it('retains creator attribution after account closure and enforces a lowered cap', async () => {
  const budget = openBudget({ accountMonthlyLimit: 2 });
  await budget.reserve({
    organizationId: ORGANIZATIONS[0],
    requestId: 'before-close',
  });
  await budget.reserve({
    organizationId: ORGANIZATIONS[1],
    requestId: 'second-before-close',
  });
  await controlPlane.query(
    "UPDATE user_accounts SET status = 'closed' WHERE id = $1",
    [CREATOR],
  );
  await expect(
    budget.reserve({
      organizationId: ORGANIZATIONS[2],
      requestId: 'after-close',
    }),
  ).resolves.toBe(false);
  await expect(
    openBudget({ accountMonthlyLimit: 1 }).reserve({
      organizationId: ORGANIZATIONS[2],
      requestId: 'lowered',
    }),
  ).resolves.toBe(false);
  const creator = await controlPlane.query(
    'SELECT created_by_user_account_id FROM organizations WHERE id = $1',
    [ORGANIZATIONS[0]],
  );
  expect(creator.rows).toEqual([{ created_by_user_account_id: CREATOR }]);
});

it.each(['customer', 'standing'] as const)(
  'keeps the other pool usable when the %s pool is exhausted',
  async (fullPool) => {
    const budget = openBudget({
      environmentMonthlyLimit: 5,
      standingMonthlyReserve: 2,
    });
    await sandbox.query(
      `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start, pool)
       SELECT 'seed-' || n, 'org_unrelated', DATE '2026-09-01', $1 FROM generate_series(1, $2::int) AS n`,
      [fullPool, fullPool === 'customer' ? 3 : 2],
    );
    const blocked = fullPool === 'customer' ? OTHER : STANDING;
    const admitted = fullPool === 'customer' ? STANDING : OTHER;
    await expect(
      budget.reserve({ organizationId: blocked, requestId: 'blocked' }),
    ).resolves.toBe(false);
    await expect(
      budget.reserve({ organizationId: admitted, requestId: 'admitted' }),
    ).resolves.toBe(true);
    const row = await sandbox.query(
      'SELECT pool FROM sandbox_dispatch_reservations WHERE request_id = $1',
      ['admitted'],
    );
    expect(row.rows).toEqual([
      { pool: fullPool === 'customer' ? 'standing' : 'customer' },
    ]);
  },
);

it('admits one contender at the final customer-pool unit across clients', async () => {
  const configuration = {
    environmentMonthlyLimit: 5,
    standingMonthlyReserve: 2,
  };
  await sandbox.query(
    `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start)
     SELECT 'seed-' || n, 'org_seed', DATE '2026-09-01' FROM generate_series(1, 2) AS n`,
  );
  const results = await Promise.all([
    openBudget(configuration).reserve({
      organizationId: ORGANIZATIONS[0],
      requestId: 'contender-a',
    }),
    openBudget(configuration).reserve({
      organizationId: OTHER,
      requestId: 'contender-b',
    }),
  ]);
  expect(results.sort()).toEqual([false, true]);
});

it('keeps pool snapshots through grant edits and rollover while new reservations follow the grant', async () => {
  const budget = openBudget();
  const organizationId = ORGANIZATIONS[0];
  const held = { organizationId, requestId: 'original-customer' };
  await budget.reserve(held);
  await controlPlane.query(
    "UPDATE organizations SET entitlements = ARRAY['sandbox_standing'] WHERE id = $1",
    [organizationId],
  );
  await budget.reserve({ organizationId, requestId: 'new-standing' });
  now = OCTOBER;
  await expect(budget.reserve(held)).resolves.toBe(true);
  const moved = await sandbox.query(
    'SELECT pool, month_start::text FROM sandbox_dispatch_reservations WHERE request_id = $1',
    [held.requestId],
  );
  expect(moved.rows).toEqual([{ pool: 'customer', month_start: '2026-10-01' }]);
  await controlPlane.query(
    'UPDATE organizations SET entitlements = ARRAY[]::text[] WHERE id = $1',
    [organizationId],
  );
  await budget.reserve({ organizationId, requestId: 'after-revoke' });
  const pools = await sandbox.query(
    'SELECT request_id, pool FROM sandbox_dispatch_reservations ORDER BY request_id',
  );
  expect(pools.rows).toEqual([
    { request_id: 'after-revoke', pool: 'customer' },
    { request_id: 'new-standing', pool: 'standing' },
    { request_id: 'original-customer', pool: 'customer' },
  ]);
});

it('revalidates the dispatch-month creator cap and commits release of a refused old unit', async () => {
  const budget = openBudget({ accountMonthlyLimit: 1 });
  const held = {
    organizationId: ORGANIZATIONS[0],
    requestId: 'held-old-month',
  };
  await budget.reserve(held);
  now = OCTOBER;
  await budget.reserve({
    organizationId: ORGANIZATIONS[1],
    requestId: 'current-month',
  });
  await expect(budget.reserve(held)).resolves.toBe(false);
  const result = await sandbox.query(
    'SELECT status FROM sandbox_dispatch_reservations WHERE request_id = $1',
    [held.requestId],
  );
  expect(result.rows).toEqual([{ status: 'released' }]);
});

it('releases an old unit before reporting missing creator policy at rollover', async () => {
  const budget = openBudget();
  const held = { organizationId: ORGANIZATIONS[0], requestId: 'held-policy' };
  await budget.reserve(held);
  await controlPlane.query(
    'UPDATE organizations SET created_by_user_account_id = NULL WHERE id = $1',
    [held.organizationId],
  );
  now = OCTOBER;
  await expect(budget.reserve(held)).rejects.toMatchObject({
    code: 'INTERNAL_ERROR',
    retryable: true,
  });
  const result = await sandbox.query(
    'SELECT status FROM sandbox_dispatch_reservations WHERE request_id = $1',
    [held.requestId],
  );
  expect(result.rows).toEqual([{ status: 'released' }]);
});

it('backfills old rows and accepts N-1 inserts with a customer pool while rejecting invalid pools', async () => {
  const session = await sandbox.connect();
  try {
    await session.query('BEGIN');
    await session.query(
      'CREATE TEMP TABLE sandbox_dispatch_reservations (request_id text PRIMARY KEY)',
    );
    await session.query(
      "INSERT INTO sandbox_dispatch_reservations VALUES ('before-migration')",
    );
    for (const migration of [
      '0088_sandbox_dispatch_budget_account_cap',
      '0089_validate_sandbox_dispatch_budget_pool',
    ]) {
      await session.query(
        readFileSync(
          join(
            __dirname,
            '../../../prisma/migrations',
            migration,
            'migration.sql',
          ),
          'utf8',
        ),
      );
    }
    await session.query(
      "INSERT INTO sandbox_dispatch_reservations (request_id) VALUES ('old-writer')",
    );
    const result = await session.query(
      'SELECT request_id, pool FROM sandbox_dispatch_reservations ORDER BY request_id',
    );
    expect(result.rows).toEqual([
      { request_id: 'before-migration', pool: 'customer' },
      { request_id: 'old-writer', pool: 'customer' },
    ]);
    await expect(
      session.query(
        "INSERT INTO sandbox_dispatch_reservations VALUES ('invalid', 'unknown')",
      ),
    ).rejects.toMatchObject({ code: '23514' });
  } finally {
    await session.query('ROLLBACK');
    session.release();
  }
});

it('retains a revoked operator standing reservation through rollover', async () => {
  const budget = openBudget();
  const held = { organizationId: STANDING, requestId: 'operator-held' };
  await expect(budget.reserve(held)).resolves.toBe(true);
  await controlPlane.query(
    'UPDATE organizations SET entitlements = ARRAY[]::text[] WHERE id = $1',
    [STANDING],
  );
  now = OCTOBER;
  await expect(budget.reserve(held)).resolves.toBe(true);
  const result = await sandbox.query(
    'SELECT pool, month_start::text FROM sandbox_dispatch_reservations WHERE request_id = $1',
    [held.requestId],
  );
  expect(result.rows).toEqual([
    { pool: 'standing', month_start: '2026-10-01' },
  ]);
  await expect(
    budget.reserve({ organizationId: STANDING, requestId: 'operator-new' }),
  ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', retryable: true });
});
