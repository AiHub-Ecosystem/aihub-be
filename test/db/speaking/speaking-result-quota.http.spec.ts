import { ulid } from 'ulid';

import type Redis from 'ioredis';

import {
  CONCURRENCY_LIMITER,
  type ConcurrencyLease,
  type ConcurrencyLimiterPort,
} from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { organizationRateLimitKey } from '@/modules/gateway/admission/infrastructure/redis-rate-limiter';
import {
  OUTSTANDING_QUOTA_RESERVATIONS,
  type OutstandingQuotaReservationRegistry,
} from '@/modules/gateway/public/outstanding-quota-reservations';
import { REDIS_GATEWAY_CLIENT } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import {
  quotaKeyForMonth,
  quotaPeriod,
} from '@/modules/metering/public/quota-counter';
import {
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import {
  SPEAKING_GRADING_JOB_REPOSITORY,
  type SpeakingGradingJobRepositoryPort,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';
import type { SpeakingV2ResultOwner } from '@/modules/speaking/grading/application/speaking-v2-result-ownership.port';
import {
  SpeakingV2Harness,
  payloadJson,
} from '../../support/speaking/speaking-v2.controller.spec-support';
import {
  createTestPool,
  sandboxTestDatabaseUrl,
  sandboxTestRedisUrl,
  testDatabaseUrl,
} from '../shared/database';
import { openFlushedSandboxRedis } from '../shared/fixtures/flushed-sandbox-redis';

const OWNER = {
  organizationId: 'org_production',
  environment: 'production' as const,
  endUserId: 'user-production',
} satisfies SpeakingV2ResultOwner;
const REQUEST_HEADERS = {
  host: 'api.aihub.test',
  'x-api-key': 'production-key',
  'x-user-identity': OWNER.endUserId,
};
const SANDBOX_OWNER = {
  organizationId: 'org_sandbox',
  environment: 'sandbox' as const,
  endUserId: 'user-sandbox',
} satisfies SpeakingV2ResultOwner;
const SANDBOX_REQUEST_HEADERS = {
  host: 'sandbox.aihub.test',
  'x-api-key': 'sandbox-key',
  'x-user-identity': SANDBOX_OWNER.endUserId,
};

let redis: Redis;
let repository: SpeakingGradingJobRepositoryPort;
let queuedJobId: string;
let pool: ReturnType<typeof createTestPool>;
let sandboxAllowanceMonth: Date;
const suffixedCallers: string[] = [];
const harness = new SpeakingV2Harness();
const sandboxHarness = new SpeakingV2Harness();

function quotaKey(organizationId = harness.callerOrganization()): string {
  return quotaKeyForMonth(organizationId, quotaPeriod(new Date()).key);
}

/**
 * Points the harness at one caller and seeds its stored results. The default
 * caller is the fixed Organization the queued job reserves quota for; tests
 * that need a clean rate window ask for a fresh one.
 */
function useCaller(suffix = ''): void {
  harness.callerSuffix = suffix;
  harness.endUserId = OWNER.endUserId;
  harness.seedStoredResults({
    organizationId: harness.callerOrganization(),
    environment: OWNER.environment,
    endUserId: OWNER.endUserId,
  });
  if (suffix !== '') suffixedCallers.push(harness.callerOrganization());
}

function queuedJob(organizationId: string): NewSpeakingGradingJob {
  return {
    jobId: `sgj_${ulid()}`,
    organizationId,
    endUserId: OWNER.endUserId,
    environment: OWNER.environment,
    identityMode: 'declared_id',
    apiKeyId: 'ak_production',
    maxConcurrent: 2,
    quotaTracked: true,
    quotaUnverified: false,
    audioAssetId: `aud_${ulid()}`,
    request: { part: 1, questionId: 'question-1' },
    createdAt: new Date(),
  };
}

beforeAll(async () => {
  redis = await openFlushedSandboxRedis();
  pool = createTestPool();
  await harness.init({
    admission: 'redis',
    databaseUrl: testDatabaseUrl(),
    redisUrl: sandboxTestRedisUrl(),
  });
  repository = harness.app.get<SpeakingGradingJobRepositoryPort>(
    SPEAKING_GRADING_JOB_REPOSITORY,
  );
  const queued = queuedJob(harness.callerOrganization());
  queuedJobId = queued.jobId;
  await repository.create(queued);
  const reservationCount = await harness.app
    .get<OutstandingQuotaReservationRegistry>(OUTSTANDING_QUOTA_RESERVATIONS)
    .count({
      organizationId: harness.callerOrganization(),
      environment: OWNER.environment,
    });
  if (reservationCount !== 1) {
    throw new Error(`expected one queued reservation, got ${reservationCount}`);
  }
  await harness.app
    .get<{ ping(): Promise<string> }>(REDIS_GATEWAY_CLIENT)
    .ping();
  await sandboxHarness.init({
    admission: 'redis',
    databaseUrl: sandboxTestDatabaseUrl(),
    redisUrl: sandboxTestRedisUrl(),
    runtimeScope: 'sandbox',
  });
  const sandboxDatabase = sandboxHarness.app.get<PrismaClientHolder>(
    RUNTIME_PRISMA_CLIENT,
  ).prisma;
  await sandboxDatabase.orm.public.Organization.upsert({
    create: {
      id: SANDBOX_OWNER.organizationId,
      name: 'Speaking Sandbox test',
      entitlements: ['sandbox_standing'],
    },
    update: {},
    conflictOn: ['id'],
  });
  sandboxAllowanceMonth = quotaPeriod(new Date()).start;
  const sandboxAllowanceDate = sandboxAllowanceMonth.toISOString().slice(0, 10);
  await sandboxDatabase.orm.public.SandboxAllowanceDefault.upsert({
    create: { monthStart: sandboxAllowanceDate, allowance: 500 },
    update: { allowance: 500 },
    conflictOn: ['monthStart'],
  });
  sandboxHarness.endUserId = SANDBOX_OWNER.endUserId;
  sandboxHarness.seedStoredResults(SANDBOX_OWNER);
  const sandboxRedisClient = sandboxHarness.app.get<{
    waitUntilReady(signal: AbortSignal): Promise<boolean>;
  }>(REDIS_GATEWAY_CLIENT);
  if (!(await sandboxRedisClient.waitUntilReady(AbortSignal.timeout(5_000)))) {
    throw new Error('Sandbox Redis did not become ready');
  }
});

afterAll(async () => {
  const sandboxDatabase = sandboxHarness.app.get<PrismaClientHolder>(
    RUNTIME_PRISMA_CLIENT,
  ).prisma;
  await sandboxDatabase.orm.public.SandboxAllowanceDefault.where({
    monthStart: sandboxAllowanceMonth.toISOString().slice(0, 10),
  }).deleteAndCount();
  await harness.close();
  await sandboxHarness.close();
  await redis.del(
    quotaKey('org_production'),
    ...suffixedCallers.flatMap((caller) => [
      quotaKey(caller),
      organizationRateLimitKey(caller),
    ]),
  );
  await redis.quit();
  await pool.query('DELETE FROM speaking_grading_jobs WHERE job_id = $1', [
    queuedJobId,
  ]);
  await pool.end();
});

beforeEach(async () => {
  harness.reset();
  useCaller();
  await redis.set(quotaKey(), '0');
});

it('keeps all three stored-result GETs available in Sandbox through Redis admission', async () => {
  sandboxHarness.monthlyRequestQuota = 0;

  expect(
    await sandboxHarness.readStoredResultStatuses(SANDBOX_REQUEST_HEADERS),
  ).toEqual([200, 200, 200]);
  expect(sandboxHarness.admissionConsume).toHaveBeenCalledTimes(3);
  expect(sandboxHarness.admittedQuotas()).toEqual([null, null, null]);
});

it.each([
  ['exhausted usage', 1, '1'],
  ['fully reserved allowance', 1, '0'],
  ['below quota', 10, '0'],
  ['unlimited quota', null, '0'],
] as const)(
  'keeps all three stored-result GETs available after %s through Redis admission',
  async (_label, quota, usage) => {
    harness.monthlyRequestQuota = quota;
    await redis.set(quotaKey(), usage);

    expect(await harness.readStoredResultStatuses(REQUEST_HEADERS)).toEqual([
      200, 200, 200,
    ]);
    expect(harness.admissionConsume).toHaveBeenCalledTimes(3);
    expect(harness.admittedQuotas()).toEqual([null, null, null]);
    await expect(redis.get(quotaKey())).resolves.toBe(usage);
  },
);

it('reads the result with the counter missing: no rebuild, no quota counter at all', async () => {
  harness.monthlyRequestQuota = 1;
  await redis.del(quotaKey());

  expect(await harness.readStoredResultStatuses(REQUEST_HEADERS)).toEqual([
    200, 200, 200,
  ]);
  await expect(redis.exists(quotaKey())).resolves.toBe(0);
});

it('does not count accepted Speaking reservations for a stored-result read', async () => {
  harness.monthlyRequestQuota = 1;
  const count = jest.spyOn(
    harness.app.get<OutstandingQuotaReservationRegistry>(
      OUTSTANDING_QUOTA_RESERVATIONS,
    ),
    'count',
  );

  const response = await harness.app.inject({
    method: 'GET',
    url: '/v2/ielts/speaking/responses/resp-1',
    headers: REQUEST_HEADERS,
  });

  expect(response.statusCode).toBe(200);
  expect(count).not.toHaveBeenCalled();
  count.mockRestore();
});

it('refuses a stored-result read at the concurrency limit without a provider call', async () => {
  useCaller(`_${ulid()}`);
  const limiter = harness.app.get<ConcurrencyLimiterPort>(CONCURRENCY_LIMITER);
  const leases: ConcurrencyLease[] = [];
  try {
    for (let index = 0; index < harness.maxConcurrent; index += 1) {
      const decision = await limiter.acquire({
        organizationId: harness.callerOrganization(),
        maxConcurrent: harness.maxConcurrent,
        requestId: `req_holder_${index}`,
        environment: 'production',
      });
      if (!decision.allowed) throw new Error('expected a concurrency lease');
      leases.push(decision.lease);
    }

    const refused = await harness.readStoredResults(REQUEST_HEADERS);

    expect(refused.map((result) => result.status)).toEqual([429, 429, 429]);
    for (const result of refused) {
      expect(result.body).toMatchObject({
        error: { code: 'CONCURRENCY_LIMIT' },
      });
    }
    expect(harness.providerCalls).toBe(0);
  } finally {
    for (const lease of leases) await lease.release();
  }
});

it('still rate-limits a stored-result read, which is refused without a provider call', async () => {
  useCaller(`_${ulid()}`);
  harness.rateLimitRpm = 1;
  const first = await harness.app.inject({
    method: 'GET',
    url: '/v2/ielts/speaking/responses/resp-1',
    headers: REQUEST_HEADERS,
  });
  expect(first.statusCode).toBe(200);
  const callsAfterFirst = harness.providerCalls;

  const second = await harness.app.inject({
    method: 'GET',
    url: '/v2/ielts/speaking/parts/part-1',
    headers: REQUEST_HEADERS,
  });

  expect(second.statusCode).toBe(429);
  expect(payloadJson(second)).toMatchObject({
    error: { code: 'RATE_LIMITED' },
  });
  expect(harness.providerCalls).toBe(callsAfterFirst);
});

it.each([
  ['responses/unowned', 'response', 'unowned'],
  ['parts/unowned-part', 'part', 'unowned-part'],
  ['tests/unowned-test', 'test', 'unowned-test'],
] as const)(
  'does not forward a foreign result through real admission: %s',
  async (path, kind, id) => {
    harness.monthlyRequestQuota = 10;
    // Owned by another End-User: the caller is `OWNER.endUserId`.
    harness.ownership.seed(kind, id, {
      ...OWNER,
      organizationId: harness.callerOrganization(),
      endUserId: 'someone-else',
    });

    const response = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/${path}`,
      headers: REQUEST_HEADERS,
    });

    expect(response.statusCode).toBe(404);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(harness.providerCalls).toBe(0);
  },
);
