import { ulid } from 'ulid';

import type Redis from 'ioredis';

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
const harness = new SpeakingV2Harness();
const sandboxHarness = new SpeakingV2Harness();

function quotaKey(): string {
  return quotaKeyForMonth('org_production', quotaPeriod(new Date()).key);
}

function queuedJob(): NewSpeakingGradingJob {
  return {
    jobId: `sgj_${ulid()}`,
    organizationId: OWNER.organizationId,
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

function readAllStoredResults(
  target: SpeakingV2Harness,
  headers: Record<string, string>,
) {
  return Promise.all([
    target.app.inject({
      method: 'GET',
      url: '/v2/ielts/speaking/responses/resp-1',
      headers,
    }),
    target.app.inject({
      method: 'GET',
      url: '/v2/ielts/speaking/parts/part-1',
      headers,
    }),
    target.app.inject({
      method: 'GET',
      url: '/v2/ielts/speaking/tests/test-1',
      headers,
    }),
  ]).then((responses) => responses.map((response) => response.statusCode));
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
  const queued = queuedJob();
  queuedJobId = queued.jobId;
  await repository.create(queued);
  const reservationCount = await harness.app
    .get<OutstandingQuotaReservationRegistry>(OUTSTANDING_QUOTA_RESERVATIONS)
    .count({
      organizationId: OWNER.organizationId,
      environment: OWNER.environment,
    });
  if (reservationCount !== 1) {
    throw new Error(`expected one queued reservation, got ${reservationCount}`);
  }
  harness.ownership.rows.clear();
  harness.ownership.seed('response', 'resp-1', OWNER);
  harness.ownership.seed('part', 'part-1', OWNER);
  harness.ownership.seed('test', 'test-1', OWNER);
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
  await sandboxDatabase.organization.upsert({
    where: { id: SANDBOX_OWNER.organizationId },
    update: {},
    create: {
      id: SANDBOX_OWNER.organizationId,
      name: 'Speaking Sandbox test',
      entitlements: ['sandbox_standing'],
    },
  });
  sandboxAllowanceMonth = quotaPeriod(new Date()).start;
  await sandboxDatabase.sandboxAllowanceDefault.upsert({
    where: { monthStart: sandboxAllowanceMonth },
    update: { allowance: 500 },
    create: { monthStart: sandboxAllowanceMonth, allowance: 500 },
  });
  sandboxHarness.ownership.rows.clear();
  sandboxHarness.ownership.seed('response', 'resp-1', SANDBOX_OWNER);
  sandboxHarness.ownership.seed('part', 'part-1', SANDBOX_OWNER);
  sandboxHarness.ownership.seed('test', 'test-1', SANDBOX_OWNER);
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
  await sandboxDatabase.sandboxAllowanceDefault.deleteMany({
    where: { monthStart: sandboxAllowanceMonth },
  });
  await harness.close();
  await sandboxHarness.close();
  await redis.del(quotaKey());
  await redis.quit();
  await pool.query('DELETE FROM speaking_grading_jobs WHERE job_id = $1', [
    queuedJobId,
  ]);
  await pool.end();
});

beforeEach(async () => {
  harness.monthlyRequestQuota = null;
  harness.providerCalls = 0;
  harness.outboundHeaders = undefined;
  harness.admissionConsume.mockClear();
  await redis.set(quotaKey(), '0');
});

it('keeps all three stored-result GETs available in Sandbox through Redis admission', async () => {
  sandboxHarness.monthlyRequestQuota = 0;

  expect(
    await readAllStoredResults(sandboxHarness, SANDBOX_REQUEST_HEADERS),
  ).toEqual([200, 200, 200]);
  expect(sandboxHarness.admissionConsume).toHaveBeenCalledTimes(3);
  expect(
    sandboxHarness.admissionConsume.mock.calls.map(
      ([request]: [{ readonly monthlyRequestQuota: number | null }]) =>
        request.monthlyRequestQuota,
    ),
  ).toEqual([null, null, null]);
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

    expect(await readAllStoredResults(harness, REQUEST_HEADERS)).toEqual([
      200, 200, 200,
    ]);
    expect(harness.admissionConsume).toHaveBeenCalledTimes(3);
    expect(
      harness.admissionConsume.mock.calls.map(
        ([request]: [{ readonly monthlyRequestQuota: number | null }]) =>
          request.monthlyRequestQuota,
      ),
    ).toEqual([null, null, null]);
    await expect(redis.get(quotaKey())).resolves.toBe(usage);
  },
);

it('reads the result with the counter missing: no rebuild, no quota counter at all', async () => {
  harness.monthlyRequestQuota = 1;
  await redis.del(quotaKey());

  expect(await readAllStoredResults(harness, REQUEST_HEADERS)).toEqual([
    200, 200, 200,
  ]);
  await expect(redis.exists(quotaKey())).resolves.toBe(0);
});

it('does not count accepted Speaking reservations for a stored-result read', async () => {
  harness.monthlyRequestQuota = 1;
  const countInFlight = jest.spyOn(repository, 'countInFlight');

  const response = await harness.app.inject({
    method: 'GET',
    url: '/v2/ielts/speaking/responses/resp-1',
    headers: REQUEST_HEADERS,
  });

  expect(response.statusCode).toBe(200);
  expect(countInFlight).not.toHaveBeenCalled();
  countInFlight.mockRestore();
});

it.each([
  'responses/unowned',
  'parts/unowned-part',
  'tests/unowned-test',
] as const)(
  'does not forward a foreign result through real admission: %s',
  async (path) => {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/${path}`,
      headers: REQUEST_HEADERS,
    });

    expect(response.statusCode).toBe(404);
    expect(payloadJson(response)).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(harness.outboundHeaders).toBeUndefined();
  },
);
