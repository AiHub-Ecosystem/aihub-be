import { createHash, randomUUID } from 'node:crypto';

import type Redis from 'ioredis';

import type { GradedAdmissionRequest } from '@/modules/gateway/admission/application/graded-admission.port';
import {
  GRADED_ADMISSION_SCRIPT,
  RedisGradedAdmission,
} from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import {
  organizationRateLimitKey,
  sandboxApiKeyRateLimitKey,
} from '@/modules/gateway/admission/infrastructure/redis-rate-limiter';
import { admitGradedRequest } from '@/modules/gateway/graded-request/application/admit-graded-request';
import { ORGANIZATION_RETRY_BUDGET_POLICY } from '@/modules/gateway/graded-request/application/retry-budget-policy';
import {
  type RedisGatewayClient,
  createRedisGatewayClient,
} from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import {
  quotaKeyForMonth,
  quotaPeriod,
} from '@/modules/metering/public/quota-counter';
import { createRedisMeteringClient } from '@/modules/metering/quota/infrastructure/redis-metering.client';
import { RedisQuotaCounter } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import { sandboxTestRedisUrl } from '../shared/database';
import { openFlushedSandboxRedis } from '../shared/fixtures/flushed-sandbox-redis';

// The combined script is the one place the rate limit, the Organization retry
// budget, and the monthly quota are ordered (ADR-0057). Fakes cannot show the
// order or the sliding window, so this runs the real script on a real Redis.

let redis: Redis;
let client: RedisGatewayClient;
let meteringClient: NonNullable<ReturnType<typeof createRedisMeteringClient>>;
let admission: RedisGradedAdmission;

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function request(
  overrides: Partial<GradedAdmissionRequest> = {},
): GradedAdmissionRequest {
  return {
    apiKeyId: `ak_${randomUUID()}`,
    rateLimitRpm: 100,
    organizationId: `org_${randomUUID()}`,
    requestId: `req_${randomUUID()}`,
    operation: 'writing.task1.grade',
    idempotencyKey: `key_${randomUUID()}`,
    environment: 'production',
    monthlyRequestQuota: null,
    hardStopOnQuota: false,
    retryBudgetPolicy: ORGANIZATION_RETRY_BUDGET_POLICY,
    ...overrides,
  };
}

function quotaKey(organizationId: string): string {
  return quotaKeyForMonth(organizationId, quotaPeriod(new Date()).key);
}

function retryPrefix(
  organizationId: string,
  environment: 'production' | 'sandbox' = 'production',
): string {
  return `aihub:v1:org-retry:{${digest(organizationId)}}:${environment}`;
}

beforeAll(async () => {
  redis = await openFlushedSandboxRedis();
  const created = createRedisGatewayClient(sandboxTestRedisUrl());
  if (created === undefined) throw new Error('expected a Redis gateway client');
  client = created;
  const createdMetering = createRedisMeteringClient(sandboxTestRedisUrl());
  if (createdMetering === undefined)
    throw new Error('expected a Redis metering client');
  meteringClient = createdMetering;
  // The gateway client has no offline queue, so a command sent before the
  // socket connects fails; wait for the first PING.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await client.ping();
      break;
    } catch (error) {
      if (attempt >= 50) throw error;
      // real-timer-ok: the Redis admission window is part of this database-lane assertion
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      await meteringClient.get('aihub:v1:quota:__warmup__:2026-01');
      break;
    } catch (error) {
      if (attempt >= 50) throw error;
      // real-timer-ok: this database-lane assertion requires a live Redis client
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  admission = new RedisGradedAdmission(
    client,
    undefined,
    undefined,
    undefined,
    new RedisQuotaCounter(meteringClient),
  );
});

afterAll(async () => {
  await client?.quit();
  await meteringClient.quit();
  await redis?.quit().catch(() => undefined);
});

describe('graded admission script on a real Redis', () => {
  it('admits a request and reports the key standing', async () => {
    const decision = await admission.consume(request({ rateLimitRpm: 5 }));

    expect(decision).toMatchObject({
      stage: 'admitted',
      rate: { limit: 5, remaining: 4 },
    });
  });

  it('refuses with rate_limit once the key passes its per-minute count', async () => {
    const input = request({ rateLimitRpm: 2 });

    await admission.consume({ ...input, requestId: 'r1' });
    await admission.consume({ ...input, requestId: 'r2' });
    const third = await admission.consume({ ...input, requestId: 'r3' });

    expect(third.stage).toBe('rate_limit');
  });

  it('allows one same-key repeat for one first attempt, then refuses with retry_budget', async () => {
    const input = request();

    const first = await admission.consume({ ...input, requestId: 'r1' });
    const repeat = await admission.consume({ ...input, requestId: 'r2' });
    const second = await admission.consume({ ...input, requestId: 'r3' });

    expect([first.stage, repeat.stage, second.stage]).toEqual([
      'admitted',
      'admitted',
      'retry_budget',
    ]);
    if (second.stage !== 'retry_budget') throw new Error('expected a refusal');
    expect(second.retryAfterMs).toBeGreaterThan(0);
  });

  it('counts nothing for a refused repeat, and the allowance widens as first attempts grow', async () => {
    const organizationId = `org_${randomUUID()}`;
    const input = request({ organizationId });
    const prefix = retryPrefix(organizationId);

    await admission.consume({ ...input, requestId: 'r1' });
    await admission.consume({ ...input, requestId: 'r2' });
    const refusedOnce = await admission.consume({ ...input, requestId: 'r3' });
    const refusedTwice = await admission.consume({ ...input, requestId: 'r4' });

    expect([refusedOnce.stage, refusedTwice.stage]).toEqual([
      'retry_budget',
      'retry_budget',
    ]);
    await expect(redis.zcard(`${prefix}:first`)).resolves.toBe(1);
    await expect(redis.zcard(`${prefix}:repeats`)).resolves.toBe(1);

    // 20 first attempts in the window allow floor(20 * 10%) = 2 repeats.
    for (let index = 0; index < 19; index += 1) {
      await admission.consume(request({ organizationId }));
    }
    const widened = await admission.consume({ ...input, requestId: 'r5' });

    expect(widened.stage).toBe('admitted');
    await expect(redis.zcard(`${prefix}:repeats`)).resolves.toBe(2);
  });

  it('treats the same key on another operation as a new first attempt', async () => {
    const organizationId = `org_${randomUUID()}`;
    const input = request({ organizationId });

    await admission.consume({ ...input, requestId: 'r1' });
    await admission.consume({ ...input, requestId: 'r2' });
    const otherOperation = await admission.consume({
      ...input,
      requestId: 'r3',
      operation: 'writing.task2.grade',
    });

    expect(otherOperation.stage).toBe('admitted');
    await expect(
      redis.zcard(`${retryPrefix(organizationId)}:first`),
    ).resolves.toBe(2);
    await expect(
      redis.zcard(`${retryPrefix(organizationId)}:repeats`),
    ).resolves.toBe(1);
  });

  it('keeps Sandbox first attempts out of the Production allowance (#2404)', async () => {
    const organizationId = `org_${randomUUID()}`;

    // A noisy Sandbox key floods first attempts; they belong to the Sandbox
    // pool alone.
    for (let index = 0; index < 12; index += 1) {
      await admission.consume({
        ...request({ organizationId }),
        environment: 'sandbox',
        requestId: `sandbox-first-${index}`,
      });
    }
    await expect(
      redis.zcard(`${retryPrefix(organizationId, 'sandbox')}:first`),
    ).resolves.toBe(12);
    await expect(
      redis.zcard(`${retryPrefix(organizationId, 'production')}:first`),
    ).resolves.toBe(0);

    // The Production pool starts empty, so its one-repeat floor admits the
    // Organization's legitimate same-key retry despite the Sandbox flood.
    const production = request({ organizationId });
    await admission.consume({ ...production, requestId: 'p1' });
    const retry = await admission.consume({ ...production, requestId: 'p2' });

    expect(retry.stage).toBe('admitted');
    await expect(
      redis.zcard(`${retryPrefix(organizationId, 'production')}:seen`),
    ).resolves.toBe(1);
  });

  it('keeps Sandbox retries admitted while Production repeats exhaust only their own pool (#2404)', async () => {
    const organizationId = `org_${randomUUID()}`;
    const production = request({ organizationId });
    const sandbox = request({ organizationId, environment: 'sandbox' });

    // Production burns its own allowance: one first attempt, one admitted
    // repeat, then the budget refuses.
    await admission.consume({ ...production, requestId: 'p1' });
    await admission.consume({ ...production, requestId: 'p2' });
    expect(
      (await admission.consume({ ...production, requestId: 'p3' })).stage,
    ).toBe('retry_budget');

    // Sandbox firsts and repeats are judged on their own pool and stay
    // admitted; the Production refusal does not cross environments.
    await admission.consume({ ...sandbox, requestId: 's1' });
    const sandboxRepeat = await admission.consume({
      ...sandbox,
      requestId: 's2',
    });

    expect(sandboxRepeat.stage).toBe('admitted');
  });

  it('switching the API key inside one environment does not reset the counts', async () => {
    const organizationId = `org_${randomUUID()}`;
    const input = request({ organizationId });

    await admission.consume({ ...input, apiKeyId: 'ak_a', requestId: 'r1' });
    const repeatOnAnotherKey = await admission.consume({
      ...input,
      apiKeyId: 'ak_b',
      requestId: 'r2',
    });
    const afterAnotherSwitch = await admission.consume({
      ...input,
      apiKeyId: 'ak_c',
      requestId: 'r3',
    });

    expect(repeatOnAnotherKey.stage).toBe('admitted');
    expect(afterAnotherSwitch.stage).toBe('retry_budget');
    await expect(
      redis.zcard(`${retryPrefix(organizationId)}:repeats`),
    ).resolves.toBe(1);
  });

  it('applies the rate limit before the retry budget', async () => {
    const input = request({ rateLimitRpm: 2 });

    await admission.consume({ ...input, requestId: 'r1' });
    await admission.consume({ ...input, requestId: 'r2' });
    // A third same-key repeat would also exhaust the retry budget.
    const third = await admission.consume({ ...input, requestId: 'r3' });

    expect(third.stage).toBe('rate_limit');
  });

  it('applies the retry budget before the quota', async () => {
    const input = request({ monthlyRequestQuota: 5 });
    await redis.set(quotaKey(input.organizationId), '5');

    const stages = [];
    for (const requestId of ['r1', 'r2', 'r3']) {
      stages.push((await admission.consume({ ...input, requestId })).stage);
    }

    // The first attempt and one repeat pass the retry budget and meet the
    // exhausted quota; the next repeat is refused by the retry budget first.
    expect(stages).toEqual(['quota', 'quota', 'retry_budget']);
  });

  it('refuses with quota only once the counter reaches the quota', async () => {
    const input = request({ monthlyRequestQuota: 5 });
    await redis.set(quotaKey(input.organizationId), '4');
    const under = await admission.consume(input);
    await redis.set(quotaKey(input.organizationId), '5');
    const reached = await admission.consume(request({ ...input }));

    expect(under.stage).toBe('admitted');
    expect(reached).toMatchObject({ stage: 'quota', quota: 5 });
  });

  it('refuses a zero quota with an empty counter', async () => {
    const input = request({ monthlyRequestQuota: 0, hardStopOnQuota: true });
    await redis.set(quotaKey(input.organizationId), '0');

    await expect(admission.consume(input)).resolves.toMatchObject({
      stage: 'quota',
      quota: 0,
    });
  });

  it.each([
    'speaking.v2.response-get',
    'speaking.v2.part-get',
    'speaking.v2.test-get',
  ] as const)(
    'bypasses exhausted production quota for %s while retaining rate limiting',
    async (operation) => {
      const organizationId = `org_${randomUUID()}`;
      const input = {
        apiKeyId: `ak_${randomUUID()}`,
        rateLimitRpm: 1,
        organizationId,
        requestId: `req_${randomUUID()}`,
        operation,
        environment: 'production' as const,
        monthlyRequestQuota: 0,
        hardStopOnQuota: true,
      };

      await expect(redis.exists(quotaKey(organizationId))).resolves.toBe(0);
      await expect(admitGradedRequest(admission, input)).resolves.toMatchObject(
        {
          stage: 'admitted',
          rate: { limit: 1, remaining: 0 },
        },
      );
      await expect(redis.exists(quotaKey(organizationId))).resolves.toBe(0);

      await expect(
        admitGradedRequest(admission, {
          ...input,
          requestId: `req_${randomUUID()}`,
        }),
      ).resolves.toMatchObject({ stage: 'rate_limit' });
    },
  );

  it('treats an invalid counter value as unavailable and leaves it unchanged', async () => {
    const input = request({ monthlyRequestQuota: 5 });
    await redis.set(quotaKey(input.organizationId), 'not-a-number');

    await expect(
      admission.consume({ ...input, hardStopOnQuota: true }),
    ).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
    });

    await expect(redis.get(quotaKey(input.organizationId))).resolves.toBe(
      'not-a-number',
    );
  });

  it('writes nothing when a hard-stop quota counter is missing and cannot be rebuilt', async () => {
    const input = request({ monthlyRequestQuota: 5, hardStopOnQuota: true });

    await expect(admission.consume(input)).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
    });

    await expect(
      redis.exists(organizationRateLimitKey(input.organizationId)),
    ).resolves.toBe(0);
    await expect(
      redis.exists(sandboxApiKeyRateLimitKey(input.apiKeyId)),
    ).resolves.toBe(0);
    await expect(
      redis.exists(`${retryPrefix(input.organizationId)}:first`),
    ).resolves.toBe(0);
  });

  it('rebuilds a missing counter through the seeder and then admits', async () => {
    const input = request({ monthlyRequestQuota: 5, hardStopOnQuota: true });
    const seededCounter = new RedisQuotaCounter(
      meteringClient,
      undefined,
      undefined,
      {
        seed: async (organizationId) => {
          await redis.set(quotaKey(organizationId), '0');
        },
      },
    );
    const seeded = new RedisGradedAdmission(
      client,
      undefined,
      undefined,
      undefined,
      seededCounter,
    );

    const decision = await seeded.consume(input);

    expect(decision.stage).toBe('admitted');
    expect(decision).not.toHaveProperty('quotaUnverified');
  });

  it('admits a soft-quota Organization as quotaUnverified when the counter cannot be rebuilt', async () => {
    const decision = await admission.consume(
      request({ monthlyRequestQuota: 5, hardStopOnQuota: false }),
    );

    expect(decision).toMatchObject({
      stage: 'admitted',
      quotaUnverified: true,
    });
  });
});

describe('graded admission retry ledger', () => {
  function scriptKeys(organizationId: string, apiKeyId: string): string[] {
    const prefix = retryPrefix(organizationId);
    return [
      organizationRateLimitKey(organizationId),
      `${prefix}:first`,
      `${prefix}:repeats`,
      `${prefix}:seen`,
      sandboxApiKeyRateLimitKey(apiKeyId),
    ];
  }

  function run(
    keys: readonly string[],
    member: string,
    requestId: string,
    cap = ORGANIZATION_RETRY_BUDGET_POLICY.seenKeyCap,
  ): Promise<readonly number[]> {
    const policy = ORGANIZATION_RETRY_BUDGET_POLICY;
    return client.evalNumbers(
      GRADED_ADMISSION_SCRIPT,
      5,
      ...keys,
      '1000',
      '1',
      member,
      requestId,
      String(cap),
      String(policy.windowMs),
      String(policy.windowTtlSeconds),
      String(policy.retentionMs),
      String(policy.retentionTtlSeconds),
      String(policy.repeatAllowanceRatio),
      '',
      '0',
      '',
      '0',
      '',
    );
  }

  it('bounds the remembered keys at the cap, dropping the oldest', async () => {
    const keys = scriptKeys(`org_${randomUUID()}`, `ak_${randomUUID()}`);

    for (let index = 0; index < 5; index += 1) {
      await run(keys, `member-${index}`, `req-${index}`, 3);
    }

    await expect(redis.zcard(keys[3] ?? '')).resolves.toBe(3);
    await expect(redis.zscore(keys[3] ?? '', 'member-0')).resolves.toBeNull();
    await expect(
      redis.zscore(keys[3] ?? '', 'member-4'),
    ).resolves.not.toBeNull();
  });

  it('counts a key dropped at the cap as a first attempt, not a repeat', async () => {
    const keys = scriptKeys(`org_${randomUUID()}`, `ak_${randomUUID()}`);

    for (let index = 0; index < 4; index += 1) {
      await run(keys, `member-${index}`, `req-${index}`, 3);
    }
    const [result] = await run(keys, 'member-0', 'req-again', 3);

    expect(result).toBe(0);
    await expect(redis.zcard(keys[2] ?? '')).resolves.toBe(0);
    await expect(redis.zcard(keys[1] ?? '')).resolves.toBe(5);
  });

  it('forgets attempts older than the 60-second window', async () => {
    const keys = scriptKeys(`org_${randomUUID()}`, `ak_${randomUUID()}`);
    const now = Date.now();
    const old = now - 10 * 60_000;
    // The key is already seen, with one first attempt in the window and one
    // repeat that has aged out of it.
    await redis.zadd(keys[3] ?? '', now + 86_400_000, 'seen-member');
    await redis.zadd(keys[1] ?? '', now, 'first-attempt');
    await redis.zadd(keys[2] ?? '', old, 'aged-repeat');

    const [result] = await run(keys, 'seen-member', 'req-repeat');

    expect(result).toBe(0);
    await expect(
      redis.zscore(keys[2] ?? '', 'aged-repeat'),
    ).resolves.toBeNull();
  });

  it('refuses the same repeat while the earlier repeat is still inside the window', async () => {
    const keys = scriptKeys(`org_${randomUUID()}`, `ak_${randomUUID()}`);
    const now = Date.now();
    await redis.zadd(keys[3] ?? '', now + 86_400_000, 'seen-member');
    await redis.zadd(keys[1] ?? '', now, 'first-attempt');
    await redis.zadd(keys[2] ?? '', now, 'recent-repeat');

    const [result] = await run(keys, 'seen-member', 'req-repeat');

    expect(result).toBe(2);
  });
});
