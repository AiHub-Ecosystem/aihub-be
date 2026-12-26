import { ulid } from 'ulid';

import { RedisGradedAdmission } from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import {
  admitGradedRequest,
  gradedAdmissionPolicy,
} from '@/modules/gateway/graded-request/application/admit-graded-request';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { PostgresOrganizationTermsRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-terms.repository';
import { createPostgresIdentityClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { quotaKeyForMonth } from '@/modules/metering/public/quota-counter';
import { QuotaReconciliationService } from '@/modules/metering/quota/application/quota-reconciliation';
import { PostgresMonthlyBillableUsage } from '@/modules/metering/quota/infrastructure/postgres-monthly-billable-usage';
import { PostgresQuotaReconciliationRepository } from '@/modules/metering/quota/infrastructure/postgres-quota-reconciliation.repository';
import { RedisQuotaCounter } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import { RedisQuotaReconciliationCounter } from '@/modules/metering/quota/infrastructure/redis-quota-reconciliation.counter';
import { RedisQuotaSeeder } from '@/modules/metering/quota/infrastructure/redis-quota-seed';

import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createPostgresMeteringClient } from '../shared/fixtures/postgres-metering.fixture-client';

import {
  ORGANIZATION_A,
  SHARED_MONTH,
  TEST_NOW,
  createTenantIdentity,
  createTenantIsolationRedisClients,
  resetTenantIsolation,
  seedTenantIsolation,
} from './fixtures';

// #2434: Redis holds only the month's usage and the quota comes from the
// database, so an operator's change must reach the next admission by itself.

const NOOP_LOGGER = { warn: () => undefined, log: () => undefined };
const COUNTER_KEY = quotaKeyForMonth(ORGANIZATION_A, SHARED_MONTH);
const OPERATION = 'writing.task1.grade';

describe('monthly quota changed by an operator', () => {
  const pool = createTestPool();
  const identity = createPostgresIdentityClient(testDatabaseUrl());
  const metering = createPostgresMeteringClient(testDatabaseUrl());
  const redis = createTenantIsolationRedisClients();
  const apiKeys = new PostgresApiKeyRepository(identity, identity);
  const terms = new PostgresOrganizationTermsRepository(identity);
  const counter = new RedisQuotaCounter(
    redis.gateway,
    () => TEST_NOW,
    NOOP_LOGGER,
    new RedisQuotaSeeder(
      redis.gateway,
      new PostgresMonthlyBillableUsage(metering),
    ),
  );
  const admission = new RedisGradedAdmission(
    redis.gateway,
    () => TEST_NOW.getTime(),
    () => 0,
    NOOP_LOGGER,
    counter,
  );
  let keyHash: string;

  beforeEach(async () => {
    await resetTenantIsolation(pool, redis.raw);
    const apiKey = generateOrganizationApiKey(TEST_NOW);
    keyHash = apiKey.hash;
    await seedTenantIsolation(
      pool,
      await createTenantIdentity('https://tenant-a.example.test', 'key-a'),
      await createTenantIdentity('https://tenant-b.example.test', 'key-b'),
      apiKey,
      generateOrganizationApiKey(TEST_NOW),
    );
  });

  afterAll(async () => {
    await identity.close();
    await metering.close?.();
    await pool.end();
    await redis.raw.quit();
  });

  async function setQuota(monthlyRequestQuota: number | null): Promise<void> {
    const result = await terms.setTerms({
      organizationId: ORGANIZATION_A,
      actorUsername: 'tenant-isolation-actor',
      terms: { monthlyRequestQuota },
      requestId: `req_${ulid()}`,
      occurredAt: TEST_NOW,
    });
    expect(result.kind).toBe('changed');
  }

  /** One graded request under the terms its API key authenticates with now. */
  async function grade(): Promise<string> {
    const key = await apiKeys.findByHash(keyHash);
    if (key === null) throw new Error('the seeded key must exist');
    const requestId = `req_${ulid()}`;
    const input = {
      apiKeyId: 'ak_quota_terms_change',
      rateLimitRpm: key.rateLimitRpm,
      organizationId: ORGANIZATION_A,
      requestId,
      operation: OPERATION,
      environment: 'production',
      monthlyRequestQuota: key.monthlyRequestQuota,
      hardStopOnQuota: key.hardStopOnQuota,
    } as const;
    const decision = await admitGradedRequest(admission, input);
    if (decision.stage !== 'admitted') return decision.stage;

    // What metering does for a delivered result: count it only for a tracked
    // Organization, and always write the usage row.
    if (gradedAdmissionPolicy(input).quotaTracked) {
      await counter.increment({ organizationId: ORGANIZATION_A, requestId });
    }
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, service, operation,
         environment, outcome, http_status, billable_requests,
         metering_status, total_ms, created_at)
       VALUES ($1, $2, 'ak_quota_terms_change', 'writing', $3, 'production',
               'success', 200, 1, 'complete', 10, $4)`,
      [requestId, ORGANIZATION_A, OPERATION, TEST_NOW],
    );
    return decision.stage;
  }

  it('applies a raised and a lowered quota to the next request and keeps the count', async () => {
    expect(await grade()).toBe('admitted');
    expect(await grade()).toBe('quota');

    await setQuota(2);
    expect(await redis.raw.get(COUNTER_KEY)).toBe('1');
    expect(await grade()).toBe('admitted');
    expect(await grade()).toBe('quota');

    await setQuota(3);
    await setQuota(1);
    expect(await grade()).toBe('quota');
    expect(await redis.raw.get(COUNTER_KEY)).toBe('2');
  });

  it('counts earlier usage when an Organization without a quota receives one', async () => {
    await setQuota(null);
    expect(await grade()).toBe('admitted');
    expect(await grade()).toBe('admitted');
    expect(await redis.raw.get(COUNTER_KEY)).toBeNull();

    await setQuota(2);
    expect(await grade()).toBe('quota');
    expect(await redis.raw.get(COUNTER_KEY)).toBe('2');
  });

  // The limit the runbook states: usage recorded while the quota was `none` is
  // missing from a counter that already existed.
  it('needs a reconciliation after a quota was removed and set again in one month', async () => {
    expect(await grade()).toBe('admitted');
    await setQuota(null);
    expect(await grade()).toBe('admitted');
    await setQuota(2);
    expect(await redis.raw.get(COUNTER_KEY)).toBe('1');

    await new QuotaReconciliationService(
      new PostgresQuotaReconciliationRepository(metering),
      new RedisQuotaReconciliationCounter(redis.gateway),
      () => TEST_NOW,
    ).reconcile();

    expect(await redis.raw.get(COUNTER_KEY)).toBe('2');
    expect(await grade()).toBe('quota');
  });
});
