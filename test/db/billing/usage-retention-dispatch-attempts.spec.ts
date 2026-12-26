import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

import {
  type UsageRetentionPort,
  UsageRetentionService,
  calculateUsageRetentionCutoff,
} from '@/modules/metering/usage-recording/application/retention/usage-retention';
import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';
import { PostgresUsageRetentionRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-retention.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createPostgresMeteringClient } from '../shared/fixtures/postgres-metering.fixture-client';

// #891: the unresolved gauge leaves out an attempt while a usage row proves how
// its request ended. Retention must not remove that proof and leave the attempt.

const ORG = 'org_usage_retention_dispatch';
const OPERATION = 'writing.task1.grade';
const MINUTE_MS = 60_000;

interface SeededRequest {
  readonly id: string;
  /** Minutes from the cutoff; negative is expired. Absent: no usage row. */
  readonly usageAt?: number;
  readonly usageError?: string;
  readonly attemptAt: number;
  readonly outcome?: 'outcome_unknown' | 'response_received';
}

const EXPIRED_PAIR = { id: 'req_expired_pair', usageAt: -60, attemptAt: -50 };
const STRADDLING = { id: 'req_straddling', usageAt: -10, attemptAt: 10 };
const STRADDLING_UNKNOWN = {
  id: 'req_straddling_unknown',
  usageAt: -10,
  attemptAt: 10,
  outcome: 'outcome_unknown',
} as const;
/** Already resolved by its own outcome, so it stays its full 13 months. */
const STRADDLING_KNOWN = {
  id: 'req_straddling_known',
  usageAt: -10,
  attemptAt: 10,
  outcome: 'response_received',
} as const;
/** A timeout is not final evidence (ADR-0092): unresolved before and after. */
const TIMED_OUT = {
  id: 'req_timed_out',
  usageAt: -10,
  usageError: 'AI_SERVICE_TIMEOUT',
  attemptAt: 10,
};
const NO_USAGE = { id: 'req_no_usage', attemptAt: 10 };
const RETAINED_PAIR = { id: 'req_retained_pair', usageAt: 10, attemptAt: 11 };

describe('usage retention and the unresolved dispatch gauge', () => {
  const pool: Pool = createTestPool();
  const client = createPostgresMeteringClient(testDatabaseUrl());
  const repository = new PostgresUsageRetentionRepository(client);
  const attempts = new PostgresDispatchAttemptRepository(client);

  async function clear(): Promise<void> {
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
    await client.close?.();
    await pool.end();
  });

  async function seed(requests: readonly SeededRequest[]): Promise<void> {
    const cutoff = calculateUsageRetentionCutoff(new Date()).getTime();
    const at = (minutes: number) => new Date(cutoff + minutes * MINUTE_MS);
    for (const request of requests) {
      if (request.usageAt !== undefined) {
        const failed = request.usageError !== undefined;
        await pool.query(
          `INSERT INTO usage_records (
             request_id, organization_id, api_key_id, service, operation,
             environment, outcome, http_status, error_code, billable_requests,
             metering_status, total_ms, created_at)
           VALUES ($1, $2, 'ak_retention', 'writing', $3, 'production',
                   $4, $5, $6, $7, 'complete', 10, $8)`,
          [
            request.id,
            ORG,
            OPERATION,
            failed ? 'downstream_error' : 'success',
            failed ? 504 : 200,
            request.usageError ?? null,
            failed ? 0 : 1,
            at(request.usageAt),
          ],
        );
      }
      await pool.query(
        `INSERT INTO dispatch_attempts (
           attempt_id, request_id, organization_id, operation, created_at,
           unknown_after, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          randomUUID(),
          request.id,
          ORG,
          OPERATION,
          at(request.attemptAt),
          at(request.attemptAt + 1),
          request.outcome ?? null,
        ],
      );
    }
  }

  async function unresolved(): Promise<number> {
    const samples = await attempts.getUnresolvedByOperation();
    return samples.find(({ operation }) => operation === OPERATION)?.count ?? 0;
  }

  async function remaining(table: string): Promise<readonly string[]> {
    const result = await pool.query<{ request_id: string }>(
      `SELECT request_id FROM ${table}
       WHERE organization_id = $1 ORDER BY request_id`,
      [ORG],
    );
    return result.rows.map((row) => row.request_id);
  }

  /** The gauge after every committed step, as a scrape could read it. */
  function scrapedPort(
    samples: number[],
    failAttempts = false,
  ): UsageRetentionPort {
    const scraped = async <T>(result: Promise<T>): Promise<T> => {
      const value = await result;
      samples.push(await unresolved());
      return value;
    };
    return {
      pruneBatch: async (request) => scraped(repository.pruneBatch(request)),
      pruneUndeliveredBatch: async (request) =>
        scraped(repository.pruneUndeliveredBatch(request)),
      pruneDispatchAttempts: async (cutoff, batchSize) => {
        if (failAttempts) throw new Error('database unavailable');
        return scraped(repository.pruneDispatchAttempts(cutoff, batchSize));
      },
    };
  }

  it('never makes a resolved attempt look unresolved, and keeps the genuine ones', async () => {
    const before = await unresolved();
    await seed([
      EXPIRED_PAIR,
      STRADDLING,
      STRADDLING_UNKNOWN,
      STRADDLING_KNOWN,
      TIMED_OUT,
      NO_USAGE,
      RETAINED_PAIR,
    ]);
    expect(await unresolved()).toBe(before + 2);
    await expect(
      repository.previewPrune(calculateUsageRetentionCutoff(new Date())),
    ).resolves.toMatchObject({ usageRecords: 5, dispatchAttempts: 3 });
    const samples: number[] = [];

    // One row per batch, so the gauge is read between every two deletes.
    await expect(
      new UsageRetentionService(scrapedPort(samples), undefined, 1).prune(),
    ).resolves.toMatchObject({ deleted: 5, dispatchAttemptsDeleted: 3 });

    expect(samples.length).toBeGreaterThan(5);
    expect(new Set(samples)).toEqual(new Set([before + 2]));
    expect(await remaining('usage_records')).toEqual([RETAINED_PAIR.id]);
    expect(await remaining('dispatch_attempts')).toEqual(
      [STRADDLING_KNOWN, TIMED_OUT, NO_USAGE, RETAINED_PAIR]
        .map(({ id }) => id)
        .sort(),
    );
  });

  it('keeps the usage evidence when the dispatch-attempt phase fails', async () => {
    const before = await unresolved();
    await seed([EXPIRED_PAIR]);

    await expect(
      new UsageRetentionService(scrapedPort([], true)).prune(),
    ).rejects.toMatchObject({ code: 'DATABASE_FAILURE' });

    expect(await remaining('usage_records')).toEqual([EXPIRED_PAIR.id]);
    expect(await unresolved()).toBe(before);
  });
});
