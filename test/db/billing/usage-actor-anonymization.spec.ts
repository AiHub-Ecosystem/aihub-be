import { listInternalApiKeyIds } from '@/modules/identity/api-keys/infrastructure/postgres-internal-api-keys';
import { parseBillingMonth } from '@/modules/metering/billing/application/billing-statement';
import { PostgresBillingStatementRepository } from '@/modules/metering/billing/infrastructure/postgres-billing-statement.repository';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';
import { createPostgresMeteringClient } from '../shared/fixtures/postgres-metering.fixture-client';

const ORG = 'org_usage_anonymization';
const OTHER = 'org_usage_anonymization_other';
const MONTH = parseBillingMonth('2026-10');
const AT = new Date('2026-10-15T08:00:00Z');

describe('usage actor anonymization', () => {
  const pool = createTestPool();
  const client = createPostgresMeteringClient(testDatabaseUrl());
  const usage = new PostgresUsageActorAnonymizationRepository(client);
  const billing = new PostgresBillingStatementRepository(
    client,
    listInternalApiKeyIds,
  );

  beforeEach(async () => {
    await resetIdentityTables(pool);
    await pool.query('TRUNCATE usage_records');
    for (const id of [ORG, OTHER]) {
      await pool.query(
        `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')`,
        [id],
      );
      await pool.query(
        `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name)
         VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1)`,
        [`ak_${id}`, id],
      );
    }
  });

  afterAll(async () => {
    await client.$disconnect();
    await pool.end();
  });

  async function record(
    requestId: string,
    organizationId: string,
    actorId: string,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, actor_id, service, operation,
         environment, outcome, http_status, billable_requests, metering_status,
         total_ms, created_at)
       VALUES ($1, $2, $3, $4, 'writing', 'writing.task2.grade', 'production',
         'success', 200, 1, 'complete', 10, $5)`,
      [requestId, organizationId, `ak_${organizationId}`, actorId, AT],
    );
  }

  it('blanks one subject actor in bounded batches, keeps every row, and leaves billing totals unchanged', async () => {
    await record('req_a1', ORG, 'learner-a');
    await record('req_a2', ORG, 'learner-a');
    await record('req_a3', ORG, 'learner-a');
    await record('req_b', ORG, 'learner-b');
    await record('req_other_org', OTHER, 'learner-a');
    const before = (await billing.snapshot(MONTH, ORG)).usage;

    await expect(
      usage.anonymizeActorBatch(
        { organizationId: ORG, endUserId: 'learner-a' },
        2,
      ),
    ).resolves.toBe(2);
    await expect(
      usage.anonymizeActorBatch(
        { organizationId: ORG, endUserId: 'learner-a' },
        2,
      ),
    ).resolves.toBe(1);
    await expect(
      usage.anonymizeActorBatch(
        { organizationId: ORG, endUserId: 'learner-a' },
        2,
      ),
    ).resolves.toBe(0);

    const actors = await pool.query<{
      request_id: string;
      actor_id: string | null;
    }>(`SELECT request_id, actor_id FROM usage_records ORDER BY request_id`);
    expect(actors.rows).toEqual([
      { request_id: 'req_a1', actor_id: null },
      { request_id: 'req_a2', actor_id: null },
      { request_id: 'req_a3', actor_id: null },
      { request_id: 'req_b', actor_id: 'learner-b' },
      { request_id: 'req_other_org', actor_id: 'learner-a' },
    ]);
    expect((await billing.snapshot(MONTH, ORG)).usage).toEqual(before);
  });
});
