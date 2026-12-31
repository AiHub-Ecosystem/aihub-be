import { Pool } from 'pg';

import {
  type PostgresRawParameter,
  createPrismaRuntime,
  executeRaw,
  queryRawRows,
} from '../src/modules/persistence/persistence.module';

const ROW_COUNT = 100_000;
const BATCH_SIZE = 1_000;
const RETENTION_SPAN_DAYS = 210;
const DAY_MS = 24 * 60 * 60 * 1_000;
const USAGE_REQUEST_PREFIX = 'aihub-benchmark-retention-';
const USAGE_COLUMNS = [
  'request_id',
  'organization_id',
  'api_key_id',
  'service',
  'operation',
  'environment',
  'outcome',
  'http_status',
  'billable_requests',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'metering_status',
  'total_ms',
  'downstream_ms',
  'ai_processing_ms',
  'created_at',
] as const;
const DISPATCH_COLUMNS = [
  'attempt_id',
  'request_id',
  'organization_id',
  'operation',
  'created_at',
  'unknown_after',
  'outcome',
] as const;

interface CountRow {
  readonly count: number;
}

const localHosts = new Set(['localhost', '127.0.0.1', 'postgres']);
const localDatabases = new Set(['aihub', 'aihub_benchmark']);

function localDatabaseUrl(): string {
  if (process.env['AIHUB_BENCHMARK_SEED'] !== '1') {
    throw new Error(
      'Set AIHUB_BENCHMARK_SEED=1 to run the local benchmark seed',
    );
  }

  const databaseUrl = process.env['DATABASE_URL'];
  if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
    throw new Error('DATABASE_URL is required for the local benchmark seed');
  }

  const url = new URL(databaseUrl);
  const databaseName = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  const hasHostOverride =
    url.searchParams.has('host') || url.searchParams.has('hostaddr');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !localHosts.has(url.hostname) ||
    !localDatabases.has(databaseName) ||
    hasHostOverride
  ) {
    throw new Error(
      'The benchmark seed is restricted to local aihub or aihub_benchmark databases',
    );
  }

  return databaseUrl;
}

function createdAtFor(index: number, now: number): Date {
  const daysAgo =
    RETENTION_SPAN_DAYS -
    Math.floor((index * RETENTION_SPAN_DAYS) / (ROW_COUNT - 1));
  return new Date(now - daysAgo * DAY_MS);
}

function requestIdFor(index: number): string {
  return `${USAGE_REQUEST_PREFIX}${String(index + 1).padStart(6, '0')}`;
}

async function insertBatch(
  prisma: ReturnType<typeof createPrismaRuntime>,
  table: 'usage_records' | 'dispatch_attempts',
  columns: readonly string[],
  rows: readonly (readonly PostgresRawParameter[])[],
): Promise<void> {
  if (rows.length === 0) return;
  if (rows.some((row) => row.length !== columns.length)) {
    throw new Error(`Seed row shape does not match ${table} columns`);
  }
  const values: PostgresRawParameter[] = [];
  const tuples = rows.map((row) => {
    const slots = row.map((value) => {
      values.push(value);
      return `$${values.length}`;
    });
    return `(${slots.join(', ')})`;
  });
  await executeRaw(
    prisma,
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')}`,
    values,
  );
}

async function seed(): Promise<void> {
  const pool = new Pool({
    connectionString: localDatabaseUrl(),
    max: 1,
    connectionTimeoutMillis: 1_000,
    statement_timeout: 300_000,
    application_name: 'aihub-local-retention-seed',
  });
  const prisma = createPrismaRuntime(pool);

  try {
    await executeRaw(
      prisma,
      'DELETE FROM dispatch_attempts WHERE left(request_id, length($1)) = $1',
      [USAGE_REQUEST_PREFIX],
    );
    await executeRaw(
      prisma,
      'DELETE FROM usage_records WHERE left(request_id, length($1)) = $1',
      [USAGE_REQUEST_PREFIX],
    );

    const now = Date.now();
    for (let start = 0; start < ROW_COUNT; start += BATCH_SIZE) {
      const end = Math.min(start + BATCH_SIZE, ROW_COUNT);
      const rows = Array.from({ length: end - start }, (_, offset) => {
        const index = start + offset;
        const row = {
          requestId: requestIdFor(index),
          organizationId: 'org_benchmark_retention',
          apiKeyId: 'ak_benchmark_retention',
          service: 'ai-writing',
          operation: 'writing.task2.grade',
          environment: 'production',
          outcome: 'success',
          httpStatus: 200,
          billableRequests: 1,
          inputTokens: 100,
          outputTokens: 100,
          totalTokens: 200,
          meteringStatus: 'complete',
          totalMs: 2_200,
          downstreamMs: 2_000,
          aiProcessingMs: 1_800,
          createdAt: createdAtFor(index, now),
        };
        return [
          row.requestId,
          row.organizationId,
          row.apiKeyId,
          row.service,
          row.operation,
          row.environment,
          row.outcome,
          row.httpStatus,
          row.billableRequests,
          row.inputTokens,
          row.outputTokens,
          row.totalTokens,
          row.meteringStatus,
          row.totalMs,
          row.downstreamMs,
          row.aiProcessingMs,
          row.createdAt,
        ];
      });
      await insertBatch(prisma, 'usage_records', USAGE_COLUMNS, rows);
    }

    for (let start = 0; start < ROW_COUNT; start += BATCH_SIZE) {
      const end = Math.min(start + BATCH_SIZE, ROW_COUNT);
      const rows = Array.from({ length: end - start }, (_, offset) => {
        const index = start + offset;
        const createdAt = createdAtFor(index, now);
        return [
          `b1c00000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
          requestIdFor(index),
          'org_benchmark_retention',
          'writing.task2.grade',
          createdAt,
          new Date(createdAt.getTime() + 60_000),
          'response_received',
        ];
      });
      await insertBatch(prisma, 'dispatch_attempts', DISPATCH_COLUMNS, rows);
    }

    await executeRaw(prisma, 'ANALYZE public.usage_records');
    await executeRaw(prisma, 'ANALYZE public.dispatch_attempts');

    const [usageCountRows, dispatchCountRows] = await Promise.all([
      queryRawRows<CountRow>(
        prisma,
        'SELECT count(*)::int AS count FROM usage_records WHERE left(request_id, length($1)) = $1',
        [USAGE_REQUEST_PREFIX],
        { count: 'pg/int4@1' },
      ),
      queryRawRows<CountRow>(
        prisma,
        'SELECT count(*)::int AS count FROM dispatch_attempts WHERE left(request_id, length($1)) = $1',
        [USAGE_REQUEST_PREFIX],
        { count: 'pg/int4@1' },
      ),
    ]);
    const usageCount = usageCountRows[0]?.count ?? 0;
    const dispatchCount = dispatchCountRows[0]?.count ?? 0;

    if (usageCount !== ROW_COUNT || dispatchCount !== ROW_COUNT) {
      throw new Error('The retention benchmark seed row counts did not match');
    }

    process.stdout.write(
      `Seeded ${usageCount} usage records and ${dispatchCount} dispatch attempts over ${RETENTION_SPAN_DAYS} days.\n`,
    );
  } finally {
    await prisma.close();
    await pool.end();
  }
}

seed().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown seed error';
  process.stderr.write(`Retention benchmark seed failed: ${message}\n`);
  process.exitCode = 1;
});
