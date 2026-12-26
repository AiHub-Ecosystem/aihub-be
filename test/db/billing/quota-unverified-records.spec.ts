import type { Pool } from 'pg';

import { PostgresQuotaUnverifiedRepository } from '@/modules/metering/quota/infrastructure/unverified-usage/postgres-quota-unverified.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createPostgresMeteringClient } from '../shared/fixtures/postgres-metering.fixture-client';

// #1971: the gauge behind AIHUBQuotaUnverifiedSustained reads usage_records.

const ORG_OPEN = 'org_quota_unverified_open';
const ORG_HARD_STOP = 'org_quota_unverified_hard';
const ORG_ABSENT = 'org_quota_unverified_absent';
const ORGS = [ORG_OPEN, ORG_HARD_STOP, ORG_ABSENT];
const TASK1 = 'writing.task1.grade';
const TASK2 = 'writing.task2.grade';

describe('quota unverified record counts', () => {
  const pool: Pool = createTestPool();
  const client = createPostgresMeteringClient(testDatabaseUrl());
  const repository = new PostgresQuotaUnverifiedRepository(client);
  let sequence = 0;

  async function clear(): Promise<void> {
    await pool.query(
      'DELETE FROM usage_records WHERE organization_id = ANY($1)',
      [ORGS],
    );
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [ORGS]);
  }

  beforeEach(async () => {
    await clear();
    await pool.query(
      `INSERT INTO organizations (id, name, status, hard_stop_on_quota)
       VALUES ($1, 'Open', 'active', false), ($2, 'Hard', 'active', true)`,
      [ORG_OPEN, ORG_HARD_STOP],
    );
  });

  afterAll(async () => {
    await clear();
    await client.close?.();
    await pool.end();
  });

  async function record(input: {
    readonly organizationId: string;
    readonly operation?: string;
    readonly status?: string;
    readonly ageMinutes?: number;
  }): Promise<void> {
    sequence += 1;
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, service, operation,
         environment, outcome, http_status, billable_requests,
         metering_status, total_ms, created_at)
       VALUES ($1, $2, 'ak_unverified', 'writing', $3, 'production', 'success',
               200, 1, $4, 10,
               clock_timestamp() - $5::int * INTERVAL '1 minute')`,
      [
        `req_quota_unverified_${sequence}`,
        input.organizationId,
        input.operation ?? TASK1,
        input.status ?? 'quota_unverified',
        input.ageMinutes ?? 1,
      ],
    );
  }

  async function count(
    operation: string,
    hardStop: boolean,
  ): Promise<number | undefined> {
    return (await repository.countRecent()).find(
      (entry) => entry.operation === operation && entry.hardStop === hardStop,
    )?.count;
  }

  it('counts recent unverified records by operation and current hard stop', async () => {
    await record({ organizationId: ORG_OPEN });
    await record({ organizationId: ORG_OPEN, ageMinutes: 14 });
    await record({ organizationId: ORG_OPEN, operation: TASK2 });
    await record({ organizationId: ORG_HARD_STOP });

    expect(await count(TASK1, false)).toBe(2);
    expect(await count(TASK2, false)).toBe(1);
    expect(await count(TASK1, true)).toBe(1);
    expect(await count(TASK2, true)).toBe(0);
  });

  it('leaves out other statuses and records older than fifteen minutes', async () => {
    await record({ organizationId: ORG_OPEN, status: 'complete' });
    await record({ organizationId: ORG_OPEN, status: 'missing_usage' });
    await record({ organizationId: ORG_OPEN, ageMinutes: 16 });

    expect(await count(TASK1, false)).toBe(0);
  });

  it('counts a record whose Organization row is absent as without hard stop', async () => {
    await record({ organizationId: ORG_ABSENT });

    expect(await count(TASK1, false)).toBe(1);
  });

  it('counts a retired operation as other', async () => {
    await record({ organizationId: ORG_OPEN, operation: 'writing.retired' });

    expect(await count('other', false)).toBe(1);
  });
});
