import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

import {
  USAGE_PRUNE_BATCH_SIZE,
  type UsageRetentionEvent,
  UsageRetentionService,
  calculateUsageRetentionCutoff,
} from '@/modules/metering/usage-recording/application/retention/usage-retention';
import { PostgresUsageRetentionRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-retention.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createPostgresMeteringClient } from '../shared/fixtures/postgres-metering.fixture-client';

// #1253: `created_at` holds microseconds. A cursor rounded to milliseconds
// made a later row in the same millisecond look like a step backwards, after
// its delete had committed.

const ORG = 'org_usage_retention_cursor';
const RETAINED = 'req_cursor_retained';

/** The last row of a full batch, then the one row left for the next batch. */
const BOUNDARIES = [
  {
    label: 'one millisecond holds both, with request IDs in inverse order',
    last: { at: '2024-01-01T00:00:00.123100Z', id: 'req_cursor_z' },
    next: { at: '2024-01-01T00:00:00.123200Z', id: 'req_cursor_b' },
  },
  {
    label: 'they fall in distinct milliseconds',
    last: { at: '2024-01-01T00:00:00.123000Z', id: 'req_cursor_z' },
    next: { at: '2024-01-01T00:00:00.124000Z', id: 'req_cursor_b' },
  },
  {
    label: 'their timestamps are exactly equal',
    last: { at: '2024-01-01T00:00:00.123100Z', id: 'req_cursor_b' },
    next: { at: '2024-01-01T00:00:00.123100Z', id: 'req_cursor_z' },
  },
] as const;

const INSERT_USAGE_SQL = `
  INSERT INTO usage_records (
    request_id, organization_id, api_key_id, service, operation, environment,
    outcome, http_status, billable_requests, metering_status, total_ms,
    created_at)
  SELECT id, $1, 'ak_cursor', 'writing', 'writing.task2.grade', 'production',
    'success', 200, 1, 'complete', 10, at::timestamptz
  FROM unnest($2::text[], $3::text[]) AS seed (id, at)
`;
const INSERT_UNDELIVERED_SQL = `
  INSERT INTO undelivered_responses
    (request_id, organization_id, operation, created_at)
  SELECT id, $1, 'writing.task2.grade', at::timestamptz
  FROM unnest($2::text[], $3::text[]) AS seed (id, at)
`;

describe('usage retention cursor on PostgreSQL', () => {
  const pool: Pool = createTestPool();
  const repository = new PostgresUsageRetentionRepository(
    createPostgresMeteringClient(testDatabaseUrl()),
  );

  async function clear(): Promise<void> {
    // The prune is not scoped to an Organization, so the exact totals below
    // need every expired row of an earlier suite gone too.
    const cutoff = calculateUsageRetentionCutoff(new Date());
    for (const table of [
      'usage_records',
      'undelivered_responses',
      'dispatch_attempts',
    ]) {
      await pool.query(
        `DELETE FROM ${table} WHERE organization_id = $1 OR created_at < $2`,
        [ORG, cutoff],
      );
    }
  }

  beforeEach(clear);
  afterAll(async () => {
    await clear();
    await repository.close();
    await pool.end();
  });

  /** One full default batch ending at `last`, then `next`, then a kept row. */
  async function seed(
    sql: string,
    boundary: (typeof BOUNDARIES)[number],
  ): Promise<void> {
    const older = Array.from(
      { length: USAGE_PRUNE_BATCH_SIZE - 1 },
      (_, index) => `req_cursor_old_${String(index).padStart(4, '0')}`,
    );
    await pool.query(sql, [
      ORG,
      [...older, boundary.last.id, boundary.next.id, RETAINED],
      [
        ...older.map(() => '2023-12-31T00:00:00.000500Z'),
        boundary.last.at,
        boundary.next.at,
        new Date().toISOString(),
      ],
    ]);
  }

  it.each(BOUNDARIES)(
    'counts every delete and reaches dispatch retention when $label',
    async (boundary) => {
      await seed(INSERT_USAGE_SQL, boundary);
      await seed(INSERT_UNDELIVERED_SQL, boundary);
      await pool.query(
        `INSERT INTO dispatch_attempts
           (attempt_id, request_id, organization_id, operation, created_at,
            unknown_after, outcome)
         VALUES ($1, 'req_cursor_attempt', $2, 'writing.task2.grade',
                 '2024-01-01T00:00:00Z', '2024-01-01T00:00:01Z', NULL)`,
        [randomUUID(), ORG],
      );
      const events: UsageRetentionEvent[] = [];

      await expect(
        new UsageRetentionService(repository).prune((event) =>
          events.push(event),
        ),
      ).resolves.toMatchObject({
        batches: 2,
        deleted: USAGE_PRUNE_BATCH_SIZE + 1,
        dispatchAttemptsDeleted: 1,
        undeliveredResponsesDeleted: USAGE_PRUNE_BATCH_SIZE + 1,
      });

      expect(events.map((event) => event.type)).toEqual([
        'started',
        'completed',
      ]);
      const kept = await pool.query<{ request_id: string }>(
        `SELECT request_id FROM usage_records WHERE organization_id = $1
         UNION ALL
         SELECT request_id FROM undelivered_responses
         WHERE organization_id = $1`,
        [ORG],
      );
      expect(kept.rows.map((row) => row.request_id)).toEqual([
        RETAINED,
        RETAINED,
      ]);
    },
  );
});
