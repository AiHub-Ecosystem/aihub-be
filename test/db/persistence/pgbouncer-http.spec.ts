import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Controller, Get, Inject, Param, Post } from '@nestjs/common';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';

import { AppModule } from '@/app.module';
import {
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import { ulid } from 'ulid';

import {
  type ConnectQueryTimeouts,
  connectQueryTimeouts,
} from '../../../scripts/ci/boot/render-pgbouncer-config';
import { createTestPool, testDatabaseUrl } from '../shared/database';

const PGBOUNCER_URL = process.env['AIHUB_PGBOUNCER_TEST_URL']?.trim();
const HTTP_PROBE_SQL = 'aihub_pgbouncer_http_probe';
const STATEMENT_TIMEOUT_SQL = 'aihub_pgbouncer_statement_timeout_probe';
const LOCK_TIMEOUT_SQL = 'aihub_pgbouncer_lock_timeout_probe';
const BACKEND_HOLDER_SQL = 'aihub_pgbouncer_backend_wait_probe';
const POOLER_APPLICATION_NAME = 'aihub_pgbouncer_http_test';
const SLEEP_SECONDS = 1.25;

function prepareValueQuery(prisma: PrismaClientHolder['prisma']) {
  return prisma.prepare({ value: 'pg/text@1' }, (params) =>
    prisma.raw.sql`SELECT ${params.value}::text AS value`
      .returnsRow({ value: 'pg/text@1' })
      .build(),
  );
}

/**
 * #1868: what the production template's `connect_query` sets, read from the
 * template itself. The old copy in this file let CI and production drift.
 */
const TEMPLATE_TIMEOUTS: ConnectQueryTimeouts = connectQueryTimeouts(
  readFileSync(
    join(__dirname, '../../../ops/vault/templates/pgbouncer.ini.ctmpl'),
    'utf8',
  ),
);

@Controller('__test/pgbouncer')
class PgBouncerProbeController {
  private readonly preparedValueQuery: ReturnType<typeof prepareValueQuery>;

  constructor(
    @Inject(RUNTIME_PRISMA_CLIENT)
    private readonly runtime: PrismaClientHolder,
  ) {
    this.preparedValueQuery = prepareValueQuery(this.runtime.prisma);
  }

  @Get('prepared/:value')
  async prepared(@Param('value') value: string): Promise<{
    value: string;
    prepared: boolean;
    timeouts: ConnectQueryTimeouts;
  }> {
    return this.runtime.prisma.transaction(async (transaction) => {
      const preparedValueQuery = await this.preparedValueQuery;
      const rows = await preparedValueQuery.query(transaction, { value });
      const statements = await queryRawRows<{ statement: string }>(
        transaction,
        "\n        SELECT statement\n        FROM pg_prepared_statements\n        WHERE statement LIKE '%SELECT $1::text AS value%'\n      ",
        [],
        { statement: 'pg/text@1' },
      );
      const [timeouts] = await queryRawRows<ConnectQueryTimeouts>(
        transaction,
        "\n        SELECT (EXTRACT(EPOCH FROM current_setting('statement_timeout')::interval) * 1000)::int AS statement,\n               (EXTRACT(EPOCH FROM current_setting('lock_timeout')::interval) * 1000)::int AS lock,\n               (EXTRACT(EPOCH FROM current_setting('idle_in_transaction_session_timeout')::interval) * 1000)::int AS \"idleTransaction\"\n      ",
        [],
        {
          statement: 'pg/int4@1',
          lock: 'pg/int4@1',
          idleTransaction: 'pg/int4@1',
        },
      );
      return {
        value: rows[0]?.value ?? '',
        prepared: statements.length > 0,
        timeouts: timeouts!,
      };
    });
  }

  @Post('write/:id')
  async write(@Param('id') id: string): Promise<{ saved: true }> {
    await executeRaw(
      this.runtime.prisma,
      '\n      INSERT INTO aihub_pgbouncer_http_probe (id) VALUES ($1)\n    ',
      [id],
    );
    return { saved: true };
  }

  @Post('sleep-and-write/:id')
  async sleepAndWrite(@Param('id') id: string): Promise<{ saved: true }> {
    return this.runtime.prisma.transaction(async (transaction) => {
      await queryRawRows<{ waited: boolean }>(
        transaction,
        'SELECT true AS waited FROM pg_sleep($1) /* real-timer-ok: hold a real PostgreSQL backend during the PgBouncer HTTP probe */ /* aihub_pgbouncer_http_probe */',
        [SLEEP_SECONDS],
        { waited: 'pg/bool@1' },
      );
      await executeRaw(
        transaction,
        '\n        INSERT INTO aihub_pgbouncer_http_probe (id) VALUES ($1)\n      ',
        [id],
      );
      return { saved: true };
    });
  }

  @Get('timeout/statement')
  async statementTimeout(): Promise<{ completed: true }> {
    await queryRawRows<{ waited: boolean }>(
      this.runtime.prisma,
      'SELECT true AS waited FROM pg_sleep(8) /* real-timer-ok: prove PostgreSQL statement_timeout through PgBouncer */ /* aihub_pgbouncer_statement_timeout_probe */',
      [],
      { waited: 'pg/bool@1' },
    );
    return { completed: true };
  }

  @Post('timeout/lock')
  async lockTimeout(): Promise<{ completed: true }> {
    await executeRaw(
      this.runtime.prisma,
      "UPDATE aihub_pgbouncer_timeout_probe SET touched = touched + 1 WHERE id = 'locked' /* aihub_pgbouncer_lock_timeout_probe */",
      [],
    );
    return { completed: true };
  }

  @Get('transaction-state')
  async transactionState(): Promise<{ timeout: string }> {
    return this.runtime.prisma.transaction(async (transaction) => {
      const [row] = await queryRawRows<{ timeout: string }>(
        transaction,
        "SELECT set_config('statement_timeout', '50ms', true) AS timeout",
        [],
        { timeout: 'pg/text@1' },
      );
      return { timeout: row!.timeout };
    });
  }
}

const describePgBouncer =
  PGBOUNCER_URL === undefined ? describe.skip : describe;

describePgBouncer('PgBouncer transaction pooling over HTTP', () => {
  let app: NestFastifyApplication;
  let adminPool: Pool;
  let holderPool: Pool;
  let runtimePool: PrismaClientHolder['pool'];
  let restoreEnvironment: () => void;

  beforeAll(async () => {
    if (PGBOUNCER_URL === undefined) return;
    const poolerUrl = withApplicationName(PGBOUNCER_URL);
    restoreEnvironment = configurePoolerRuntime(poolerUrl);
    adminPool = createTestPool();
    holderPool = new Pool({
      connectionString: poolerUrl,
      max: 2,
      connectionTimeoutMillis: 1_000,
      query_timeout: 3_000,
    });
    await adminPool.query(`
      CREATE TABLE IF NOT EXISTS aihub_pgbouncer_http_probe (
        id text PRIMARY KEY
      )
    `);
    await adminPool.query(`
      CREATE TABLE IF NOT EXISTS aihub_pgbouncer_timeout_probe (
        id text PRIMARY KEY,
        touched integer NOT NULL DEFAULT 0
      )
    `);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [PgBouncerProbeController],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    runtimePool = app.get<PrismaClientHolder>(RUNTIME_PRISMA_CLIENT).pool;
  });

  beforeEach(async () => {
    if (PGBOUNCER_URL === undefined) return;
    await adminPool.query('TRUNCATE aihub_pgbouncer_http_probe');
    await adminPool.query('TRUNCATE aihub_pgbouncer_timeout_probe');
    await adminPool.query(
      "INSERT INTO aihub_pgbouncer_timeout_probe (id) VALUES ('locked')",
    );
  });

  afterAll(async () => {
    if (PGBOUNCER_URL === undefined) return;
    await adminPool.query('DROP TABLE IF EXISTS aihub_pgbouncer_timeout_probe');
    await adminPool.query('DROP TABLE IF EXISTS aihub_pgbouncer_http_probe');
    await app.close();
    await Promise.all([holderPool.end(), adminPool.end()]);
    restoreEnvironment();
  });

  it('uses prepared parameters and rejects app-pool waiters within one second', async () => {
    expect(runtimePool.options.max).toBe(1);
    const preparedOne = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/prepared/first',
    });
    const preparedTwo = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/prepared/second',
    });
    expect(preparedOne.json()).toEqual({
      value: 'first',
      prepared: true,
      timeouts: TEMPLATE_TIMEOUTS,
    });
    expect(preparedTwo.json()).toEqual({
      value: 'second',
      prepared: true,
      timeouts: TEMPLATE_TIMEOUTS,
    });

    const holderId = ulid();
    const waiterId = ulid();
    const holder = app.inject({
      method: 'POST',
      url: `/__test/pgbouncer/sleep-and-write/${holderId}`,
    });
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await waitForActiveQuery(adminPool, HTTP_PROBE_SQL, 1);

    const startedAt = performance.now();
    const response = await app.inject({
      method: 'POST',
      url: `/__test/pgbouncer/write/${waiterId}`,
    });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expectUnavailable(response);
    expect((await holder).json()).toEqual({ saved: true });

    expect(await storedIds(adminPool)).toEqual([holderId]);
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await expectNoActiveQuery(adminPool, HTTP_PROBE_SQL);
    await expectNoOrphanBackends(adminPool);
    const recovered = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/prepared/recovered',
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({
      value: 'recovered',
      prepared: true,
    });
  });

  it('returns retryable unavailability while PgBouncer has no backend slots', async () => {
    const holders = [1, 2].map(() =>
      holderPool.query(
        `SELECT pg_sleep(${SLEEP_SECONDS}) /* real-timer-ok: occupy each real PgBouncer backend slot */ /* ${BACKEND_HOLDER_SQL} */`,
      ),
    );
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await waitForActiveQuery(adminPool, BACKEND_HOLDER_SQL, 2);

    const waiterId = ulid();
    const startedAt = performance.now();
    const response = await app.inject({
      method: 'POST',
      url: `/__test/pgbouncer/write/${waiterId}`,
    });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expectUnavailable(response);

    await Promise.all(holders);
    expect(await storedIds(adminPool)).toEqual([]);
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await expectNoActiveQuery(adminPool, BACKEND_HOLDER_SQL);
    await expectNoOrphanBackends(adminPool);
    const recovered = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/prepared/backend-recovered',
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({
      value: 'backend-recovered',
      prepared: true,
    });
  });

  it('enforces the server statement timeout and returns the backend', async () => {
    // real-timer-ok: this request outlasts both the 4 s server cap and 5 s client fallback.
    const response = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/timeout/statement',
    });
    expectUnavailable(response);
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await expectNoActiveQuery(adminPool, STATEMENT_TIMEOUT_SQL);
    await expectNoOrphanBackends(adminPool);

    const recovered = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/prepared/after-statement-timeout',
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({
      value: 'after-statement-timeout',
      prepared: true,
      timeouts: TEMPLATE_TIMEOUTS,
    });
  });

  it('enforces the server lock timeout and returns the backend', async () => {
    const blocker = await adminPool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        "SELECT id FROM aihub_pgbouncer_timeout_probe WHERE id = 'locked' FOR UPDATE",
      );
      const request = app.inject({
        method: 'POST',
        url: '/__test/pgbouncer/timeout/lock',
      });
      const startedAt = performance.now();
      // real-timer-ok: the real lock holder and PgBouncer backend must progress
      await waitForActiveQuery(adminPool, LOCK_TIMEOUT_SQL, 1);
      expectUnavailable(await request);
      expect(performance.now() - startedAt).toBeLessThan(3_000);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }

    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await expectNoActiveQuery(adminPool, LOCK_TIMEOUT_SQL);
    await expectNoOrphanBackends(adminPool);
    const recovered = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/prepared/after-lock-timeout',
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toMatchObject({
      value: 'after-lock-timeout',
      prepared: true,
      timeouts: TEMPLATE_TIMEOUTS,
    });
  });

  it('does not leak transaction-local settings to the next pooled borrower', async () => {
    const local = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/transaction-state',
    });
    expect(local.json()).toEqual({ timeout: '50ms' });

    const next = await app.inject({
      method: 'GET',
      url: '/__test/pgbouncer/prepared/after-local-setting',
    });
    expect(next.statusCode).toBe(200);
    expect(next.json()).toMatchObject({
      value: 'after-local-setting',
      prepared: true,
      timeouts: TEMPLATE_TIMEOUTS,
    });
  });

  it('keeps combined app-checkout and PgBouncer wait within one second', async () => {
    const holders = [1, 2].map(() =>
      holderPool.query(
        `SELECT pg_sleep(${SLEEP_SECONDS}) /* real-timer-ok: occupy each real PgBouncer backend slot */ /* ${BACKEND_HOLDER_SQL} */`,
      ),
    );
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await waitForActiveQuery(adminPool, BACKEND_HOLDER_SQL, 2);

    const first = app.inject({
      method: 'POST',
      url: `/__test/pgbouncer/write/${ulid()}`,
    });
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await waitForApplicationPoolBorrow(runtimePool);
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await new Promise((resolve) => setTimeout(resolve, 25));

    const startedAt = performance.now();
    const second = await app.inject({
      method: 'POST',
      url: `/__test/pgbouncer/write/${ulid()}`,
    });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expectUnavailable(second);
    expectUnavailable(await first);

    await Promise.all(holders);
    expect(await storedIds(adminPool)).toEqual([]);
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await expectNoActiveQuery(adminPool, BACKEND_HOLDER_SQL);
    await expectNoOrphanBackends(adminPool);
  });
});

function configurePoolerRuntime(poolerUrl: string): () => void {
  const directUrl = testDatabaseUrl();
  const variables: Record<string, string> = {
    AIHUB_DATABASE_POOLER_ENABLED: 'true',
    AIHUB_POSTGRES_POOL_MAX_RUNTIME: '1',
    AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE: '1',
    AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ: '1',
    AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET: '1',
    DATABASE_URL: poolerUrl,
    CONTROL_PLANE_DATABASE_URL: directUrl,
    CONTROL_PLANE_READ_DATABASE_URL: directUrl,
    AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL: directUrl,
  };
  const previous = new Map(
    Object.keys(variables).map((name) => [name, process.env[name]]),
  );
  for (const [name, value] of Object.entries(variables)) {
    process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

function withApplicationName(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.searchParams.set('application_name', POOLER_APPLICATION_NAME);
  return url.toString();
}

async function waitForApplicationPoolBorrow(
  pool: PrismaClientHolder['pool'],
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (pool.totalCount === 1 && pool.idleCount === 0) return;
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the first HTTP request did not acquire its app pool client');
}

async function waitForActiveQuery(
  pool: Pool,
  marker: string,
  expectedCount: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND state = 'active'
         AND query LIKE $1`,
      [`%${marker}%`],
    );
    if ((result.rows[0]?.count ?? 0) >= expectedCount) return;
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `PostgreSQL did not observe ${expectedCount} active probe queries`,
  );
}

async function expectNoActiveQuery(pool: Pool, marker: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND state = 'active'
         AND query LIKE $1`,
      [`%${marker}%`],
    );
    if (result.rows[0]?.count === 0) return;
    // real-timer-ok: the real PgBouncer socket and backend pool must progress
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('a PgBouncer probe query remained active after completion');
}

async function storedIds(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ id: string }>(
    'SELECT id FROM aihub_pgbouncer_http_probe ORDER BY id',
  );
  return result.rows.map(({ id }) => id);
}

async function expectNoOrphanBackends(pool: Pool): Promise<void> {
  const result = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM pg_stat_activity
     WHERE datname = current_database()
       AND application_name = $1`,
    [POOLER_APPLICATION_NAME],
  );
  expect(result.rows[0]?.count ?? 0).toBeLessThanOrEqual(2);
}

function expectUnavailable(response: {
  readonly statusCode: number;
  json<T>(): T;
}): void {
  expect(response.statusCode).toBe(503);
  expect(
    response.json<{ error: { code: string; retryable: boolean } }>().error,
  ).toMatchObject({
    code: 'DATABASE_UNAVAILABLE',
    retryable: true,
  });
}
