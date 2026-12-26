import { getMetrics } from '@/common/observability/metrics/metrics';
import { INCREMENT_WITH_EXPIRY_SCRIPT } from '@/common/redis/increment-with-expiry';
import {
  AUTH_FAILURE_LIMIT,
  ApiKeyAuthenticator,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  API_KEY_LOOKUP_BUDGET_BURST,
  API_KEY_LOOKUP_FALLBACK_BURST,
  API_KEY_LOOKUP_FALLBACK_PER_SECOND,
  apiKeyLookupBudgetKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  generateOrganizationApiKey,
  hashApiKey,
} from '@/modules/identity/api-keys/application/organization-api-key-generator';
import {
  COMMAND_NOT_SENT,
  DEAD_REDIS,
  FakeLogger,
  FakeRedis,
  createAuthHarness,
  record,
  redisUnavailableCount,
} from '../../../../../../test/support/identity/redis-identity.store.spec-support';
import {
  API_KEY_LOOKUP_BUDGET_SCRIPT,
  RedisAuthFailureCounter,
} from './redis-auth-failure-counter';

async function ambiguousLookupBudgetCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_api_key_lookup_budget_ambiguous_total '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

/** Redis double that spends the shared token, then loses the reply (#2297). */
function commitLookupSpendThenFail(
  redis: FakeRedis,
  failure: () => Error,
): void {
  const committed = redis.eval.bind(redis);
  redis.eval = async (script, numberOfKeys, ...args) => {
    const result = await committed(script, numberOfKeys, ...args);
    if (script === API_KEY_LOOKUP_BUDGET_SCRIPT) throw failure();
    return result;
  };
}

describe('RedisIdentityStore', () => {
  it('counts failed authentication by IP for five minutes', async () => {
    const redis = new FakeRedis();
    const store = new RedisAuthFailureCounter('', redis);

    await expect(store.recordFailure('203.0.113.10')).resolves.toBe(1);
    await expect(store.recordFailure('203.0.113.10')).resolves.toBe(2);
    await expect(store.get('203.0.113.10')).resolves.toBe(2);
    expect(redis.expirations.get('aihub:v1:authfail:203.0.113.10')).toBe(300);
  });

  it('caps Sandbox authentication lookups per key for one minute', async () => {
    const redis = new FakeRedis();
    const counter = new RedisAuthFailureCounter('', redis);
    const hash = 'a'.repeat(64);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
    }
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(false);
    expect(redis.expirations.get(`aihub:v1:sandbox-key-auth:${hash}`)).toBe(60);
  });

  it('keeps Sandbox authentication available when Redis cannot set the lookup limit', async () => {
    const redis = new FakeRedis();
    redis.failTtlSetup = true;
    const logger = new FakeLogger();
    const counter = new RedisAuthFailureCounter('', redis, logger);

    await expect(counter.consumeSandboxKeyLookup('a'.repeat(64))).resolves.toBe(
      true,
    );
    expect(logger.warnings).toHaveLength(1);
  });

  it('keeps the per-key Sandbox cap at five lookups per minute while Redis is down', async () => {
    const logger = new FakeLogger();
    const counter = new RedisAuthFailureCounter('', DEAD_REDIS, logger);
    const hash = 'b'.repeat(64);
    const unavailableBefore = await redisUnavailableCount(
      'auth_failure_counter',
    );

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
    }
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(false);

    expect(await redisUnavailableCount('auth_failure_counter')).toBeGreaterThan(
      unavailableBefore,
    );
    expect(logger.warnings).toHaveLength(1);
    expect(JSON.stringify(logger.warnings)).not.toContain(hash);
  });

  it('keeps the per-key Sandbox cap when no Redis client is configured', async () => {
    const counter = new RedisAuthFailureCounter('', undefined);
    const hash = 'c'.repeat(64);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
    }
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(false);
  });

  it('keeps the Sandbox cap when Redis commits the increment but the reply times out', async () => {
    const redis = new FakeRedis();
    const committed = redis.eval.bind(redis);
    redis.eval = async (script, numberOfKeys, ...args) => {
      const result = await committed(script, numberOfKeys, ...args);
      if (script === INCREMENT_WITH_EXPIRY_SCRIPT) {
        throw new Error('Command timed out');
      }
      return result;
    };
    const counter = new RedisAuthFailureCounter('', redis);
    const hash = 'e'.repeat(64);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
    }
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(false);
    expect(redis.values.get(`aihub:v1:sandbox-key-auth:${hash}`)).toBe('6');
  });

  it('does not let healthy Sandbox lookups accumulate in the local floor', async () => {
    const redis = new FakeRedis();
    const counter = new RedisAuthFailureCounter('', redis);
    const hash = 'f'.repeat(64);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
    }

    // A flushed shared window (as each database test does) must not leave the
    // healthy attempts above spent in the process-local floor.
    redis.values.delete(`aihub:v1:sandbox-key-auth:${hash}`);
    redis.expirations.delete(`aihub:v1:sandbox-key-auth:${hash}`);
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
  });

  it('lets the local Sandbox count floor shared enforcement after Redis recovers', async () => {
    const redis = new FakeRedis();
    redis.failTtlSetup = true;
    let now = 1_000_000;
    const counter = new RedisAuthFailureCounter(
      '',
      redis,
      undefined,
      () => now,
    );
    const hash = 'd'.repeat(64);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
    }
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(false);

    // Recovery must not reset the window: the shared count restarts at 1, but
    // the local floor still refuses until the minute expires.
    redis.failTtlSetup = false;
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(false);

    now += 60_001;
    await expect(counter.consumeSandboxKeyLookup(hash)).resolves.toBe(true);
  });

  it('refuses the sixth fresh Sandbox lookup for a valid key while Redis is down', async () => {
    const counter = new RedisAuthFailureCounter('', DEAD_REDIS);
    const sandboxRecord = { ...record, allowedEnvironments: ['sandbox'] };
    const { repository, authenticator } = createAuthHarness(
      counter,
      undefined,
      sandboxRecord,
    );
    const credentials = {
      value: generateOrganizationApiKey(new Date()).raw,
      environment: 'sandbox' as const,
      clientIp: '203.0.113.10',
    };

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(
        authenticator.authenticate(credentials),
      ).resolves.toMatchObject({ organizationId: 'org_acme' });
    }
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      {
        code: 'RATE_LIMITED',
        httpStatus: 429,
        retryable: true,
        retryAfterMs: 60_000,
      },
    );
    expect(repository.findByHash).toHaveBeenCalledTimes(5);
  });

  it('refuses the sixth fresh Sandbox lookup for an unknown key while Redis is down', async () => {
    const counter = new RedisAuthFailureCounter('', DEAD_REDIS);
    const { repository, authenticator } = createAuthHarness(counter);
    const credentials = {
      value: generateOrganizationApiKey(new Date()).raw,
      environment: 'sandbox' as const,
      clientIp: '203.0.113.10',
    };

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(
        authenticator.authenticate(credentials),
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        httpStatus: 401,
      });
    }
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      {
        code: 'RATE_LIMITED',
        httpStatus: 429,
        retryable: true,
        retryAfterMs: 60_000,
      },
    );
    expect(repository.findByHash).toHaveBeenCalledTimes(5);
  });

  it('still authenticates a positive-cached key after the Sandbox cap is spent', async () => {
    const counter = new RedisAuthFailureCounter('', DEAD_REDIS);
    const { repository, authenticator } = createAuthHarness(counter, record);
    const raw = generateOrganizationApiKey(new Date()).raw;
    const hash = hashApiKey(raw);

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await counter.consumeSandboxKeyLookup(hash);
    }
    await expect(
      authenticator.authenticate({
        value: raw,
        environment: 'development' as const,
        clientIp: '203.0.113.10',
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });
    expect(repository.findByHash).not.toHaveBeenCalled();
  });

  it('refuses a Sandbox lookup when the failure counter throws', async () => {
    const repository = {
      findByHash: jest.fn(async () => null),
      touchLastUsed: async () => undefined,
    };
    const cache = {
      get: async () => undefined,
      beginPositiveFill: () => ({
        freshUntil: Date.now() + 60_000,
        invalidationSequence: 0,
      }),
      set: async () => undefined,
      setMiss: async () => undefined,
      delete: async () => undefined,
    };
    const authenticator = new ApiKeyAuthenticator(repository, cache, {
      get: async () => 0,
      recordFailure: async () => 1,
      consumeSandboxKeyLookup: async () => {
        throw new Error('counter exploded');
      },
      consumeUncachedLookup: async () => ({ allowed: true }),
    });

    await expect(
      authenticator.authenticate({
        value: generateOrganizationApiKey(new Date()).raw,
        environment: 'sandbox' as const,
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryable: true,
      retryAfterMs: 60_000,
    });
    expect(repository.findByHash).not.toHaveBeenCalled();
  });

  it.each(['new', 'legacy'])(
    'keeps a %s auth-failure counter local when setting its TTL fails',
    async (kind) => {
      const redis = new FakeRedis();
      const key = 'aihub:v1:authfail:203.0.113.10';
      if (kind === 'legacy') {
        redis.values.set(key, '4');
      }
      redis.failTtlSetup = true;
      const logger = new FakeLogger();
      const counter = new RedisAuthFailureCounter('', redis, logger);

      // Redis must not hold an untimed counter, but the outage cannot lift the
      // per-address bound, so the count lives in this process instead (#1511).
      await expect(counter.recordFailure('203.0.113.10')).resolves.toBe(1);

      expect(redis.values.get(key)).toBe(kind === 'legacy' ? '4' : undefined);
      expect(redis.expirations.has(key)).toBe(false);
      expect(logger.warnings).toHaveLength(1);
      expect(JSON.stringify(logger.warnings[0])).not.toContain('203.0.113.10');

      await expect(counter.recordFailure('203.0.113.10')).resolves.toBe(2);
      expect(logger.warnings).toHaveLength(1);

      redis.failTtlSetup = false;
      // The local count is a floor, so the shared counter never reads lower.
      await expect(counter.recordFailure('203.0.113.10')).resolves.toBe(
        kind === 'legacy' ? 5 : 3,
      );
      expect(redis.expirations.get(key)).toBe(300);
      expect(logger.logs).toHaveLength(1);
    },
  );

  it('keeps a failed counter write degraded across successful reads', async () => {
    const redis = new FakeRedis();
    redis.failTtlSetup = true;
    const logger = new FakeLogger();
    const counter = new RedisAuthFailureCounter('', redis, logger);

    await expect(counter.recordFailure('203.0.113.10')).resolves.toBe(1);
    await expect(counter.get('203.0.113.10')).resolves.toBe(1);
    await expect(counter.recordFailure('203.0.113.10')).resolves.toBe(2);

    expect(logger.warnings).toHaveLength(1);
    expect(logger.logs).toHaveLength(0);

    redis.failTtlSetup = false;
    await expect(counter.recordFailure('203.0.113.10')).resolves.toBe(3);
    expect(logger.warnings).toHaveLength(1);
    expect(logger.logs).toHaveLength(1);
  });

  it('shares a token bucket across counter instances and refills at the configured rate', async () => {
    const redis = new FakeRedis();
    redis.clock = 1_000_000;
    const counter = new RedisAuthFailureCounter('', redis);
    const otherCounter = new RedisAuthFailureCounter('', redis);

    for (
      let attempt = 1;
      attempt <= API_KEY_LOOKUP_BUDGET_BURST;
      attempt += 1
    ) {
      await expect(counter.consumeUncachedLookup()).resolves.toEqual({
        allowed: true,
      });
    }

    await expect(otherCounter.consumeUncachedLookup()).resolves.toEqual({
      allowed: false,
      retryAfterMs: 10,
    });
    redis.clock += 10;
    await expect(otherCounter.consumeUncachedLookup()).resolves.toEqual({
      allowed: true,
    });
    expect(redis.expirations.get(apiKeyLookupBudgetKey())).toBe(120);
  });

  it('uses a stricter burst and refill limit in the process-local fallback', async () => {
    const redis = new FakeRedis();
    redis.failLookupBudget = true;
    let now = 1_000_000;
    const counter = new RedisAuthFailureCounter(
      '',
      redis,
      undefined,
      () => now,
    );

    for (
      let attempt = 1;
      attempt <= API_KEY_LOOKUP_FALLBACK_BURST;
      attempt += 1
    ) {
      await counter.consumeUncachedLookup();
    }

    const refillMs = Math.ceil(1_000 / API_KEY_LOOKUP_FALLBACK_PER_SECOND);
    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: false,
      retryAfterMs: refillMs,
    });

    now += refillMs;
    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: true,
    });
  });

  it.each([
    'reply lost after Redis commit',
    'Command timed out',
    'Connection is closed',
    'Redis command result is invalid',
    'Connection reset while Redis failover promoted a replica',
  ])(
    'refuses without local fallback when the lookup spend outcome is ambiguous: %s',
    async (message) => {
      const redis = new FakeRedis();
      commitLookupSpendThenFail(redis, () => new Error(message));
      const counter = new RedisAuthFailureCounter('', redis);

      // The shared bucket refills one token every 10 ms (100/s), so the
      // refusal hint names that refill instead of spending a second local
      // allowance for a lookup Redis may already have paid for.
      await expect(counter.consumeUncachedLookup()).resolves.toEqual({
        allowed: false,
        retryAfterMs: 10,
      });
      expect(redis.lookupBuckets.get(apiKeyLookupBudgetKey())?.tokens).toBe(
        API_KEY_LOOKUP_BUDGET_BURST - 1,
      );
    },
  );

  it('spends no second allowance across instances when every reply is lost after commit', async () => {
    const redis = new FakeRedis();
    redis.clock = 1_000_000;
    commitLookupSpendThenFail(
      redis,
      () => new Error('reply lost after Redis commit'),
    );
    const counters = [
      new RedisAuthFailureCounter('', redis),
      new RedisAuthFailureCounter('', redis),
    ];

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        counters[attempt % counters.length]?.consumeUncachedLookup(),
      ).resolves.toEqual({ allowed: false, retryAfterMs: 10 });
    }
    expect(redis.lookupBuckets.get(apiKeyLookupBudgetKey())?.tokens).toBe(
      API_KEY_LOOKUP_BUDGET_BURST - 5,
    );

    // Neither process spent its local fallback, so each keeps its full burst
    // for a later command that is provably never sent.
    redis.eval = () => Promise.reject(new Error(COMMAND_NOT_SENT));
    for (const counter of counters) {
      for (
        let attempt = 0;
        attempt < API_KEY_LOOKUP_FALLBACK_BURST;
        attempt += 1
      ) {
        await expect(counter.consumeUncachedLookup()).resolves.toEqual({
          allowed: true,
        });
      }
    }
  });

  it('refuses before Postgres when the lookup-budget reply is ambiguous', async () => {
    const redis = new FakeRedis();
    commitLookupSpendThenFail(
      redis,
      () => new Error('reply lost after Redis commit'),
    );
    const counter = new RedisAuthFailureCounter('', redis);
    const { repository, authenticator } = createAuthHarness(counter);

    await expect(
      authenticator.authenticate({
        value: generateOrganizationApiKey(new Date()).raw,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryable: true,
      retryAfterMs: 10,
    });
    expect(repository.findByHash).not.toHaveBeenCalled();
  });

  it('refuses without local fallback when Redis commits but replies with an invalid result', async () => {
    const redis = new FakeRedis();
    const committed = redis.eval.bind(redis);
    redis.eval = async (script, numberOfKeys, ...args) => {
      const result = await committed(script, numberOfKeys, ...args);
      return script === API_KEY_LOOKUP_BUDGET_SCRIPT ? 0 : result;
    };
    const counter = new RedisAuthFailureCounter('', redis);

    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: false,
      retryAfterMs: 10,
    });
    expect(redis.lookupBuckets.get(apiKeyLookupBudgetKey())?.tokens).toBe(
      API_KEY_LOOKUP_BUDGET_BURST - 1,
    );
  });

  it('refuses before Postgres from every instance when replies are lost after commit', async () => {
    const redis = new FakeRedis();
    redis.clock = 1_000_000;
    commitLookupSpendThenFail(
      redis,
      () => new Error('reply lost after Redis commit'),
    );
    const harnesses = [
      new RedisAuthFailureCounter('', redis),
      new RedisAuthFailureCounter('', redis),
    ].map((counter) => createAuthHarness(counter));

    for (const harness of harnesses) {
      await expect(
        harness.authenticator.authenticate({
          value: generateOrganizationApiKey(new Date()).raw,
          environment: 'production' as const,
          clientIp: '203.0.113.10',
        }),
      ).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        httpStatus: 429,
        retryable: true,
        retryAfterMs: 10,
      });
      expect(harness.repository.findByHash).not.toHaveBeenCalled();
    }
    expect(redis.lookupBuckets.get(apiKeyLookupBudgetKey())?.tokens).toBe(
      API_KEY_LOOKUP_BUDGET_BURST - 2,
    );
  });

  it('distinguishes an ambiguous admission from Redis being unavailable', async () => {
    const redis = new FakeRedis();
    commitLookupSpendThenFail(
      redis,
      () => new Error('reply lost after Redis commit'),
    );
    const logger = new FakeLogger();
    const counter = new RedisAuthFailureCounter('', redis, logger);
    const ambiguousBefore = await ambiguousLookupBudgetCount();
    const unavailableBefore = await redisUnavailableCount(
      'auth_failure_counter',
    );

    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: false,
      retryAfterMs: 10,
    });

    expect(await ambiguousLookupBudgetCount()).toBe(ambiguousBefore + 1);
    expect(await redisUnavailableCount('auth_failure_counter')).toBe(
      unavailableBefore + 1,
    );
    expect(logger.warnings).toHaveLength(1);
    expect(logger.warnings[0]).toMatchObject({
      event: 'redis_degraded',
      seam: 'auth_failure_counter',
    });
    expect(logger.warnings[0]?.['reason']).toBe(
      'ambiguous API-key lookup budget result',
    );
    expect(JSON.stringify(logger.warnings)).not.toContain(
      'reply lost after Redis commit',
    );
  });

  it('reports missing Redis without exposing request identifiers', async () => {
    const logger = new FakeLogger();
    const counter = new RedisAuthFailureCounter('', undefined, logger);
    const before = await redisUnavailableCount('auth_failure_counter');

    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: true,
    });
    await counter.get('203.0.113.10');

    expect(logger.warnings).toHaveLength(1);
    expect(JSON.stringify(logger.warnings)).not.toContain('203.0.113.10');
    expect(await redisUnavailableCount('auth_failure_counter')).toBeGreaterThan(
      before,
    );
  });

  it('keeps counting an over-threshold address when every Redis command fails', async () => {
    const counter = new RedisAuthFailureCounter('', DEAD_REDIS);

    for (let attempt = 1; attempt <= 20; attempt += 1) {
      await expect(counter.recordFailure('203.0.113.10')).resolves.toBe(
        attempt,
      );
    }

    await expect(counter.get('203.0.113.10')).resolves.toBe(20);
    await expect(counter.consumeUncachedLookup()).resolves.toEqual({
      allowed: true,
    });
  });

  it('refuses an over-threshold local IP before Postgres during a Redis outage', async () => {
    const counter = new RedisAuthFailureCounter('', DEAD_REDIS);
    const { repository, authenticator } = createAuthHarness(counter);
    const clientIp = '203.0.113.10';
    for (let attempt = 0; attempt < AUTH_FAILURE_LIMIT; attempt += 1) {
      await counter.recordFailure(clientIp);
    }

    await expect(
      authenticator.authenticate({
        value: generateOrganizationApiKey(new Date()).raw,
        environment: 'production' as const,
        clientIp,
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(repository.findByHash).not.toHaveBeenCalled();
  });

  it.each([
    ['oversized 401-digit decimal', '9'.repeat(401)],
    ['above MAX_SAFE_INTEGER', String(Number.MAX_SAFE_INTEGER + 1)],
    ['negative integer', '-1'],
    ['fraction', '1.5'],
    ['overflow exponent', '1e309'],
    ['non-numeric string', 'not-a-number'],
    ['leading zero', '01'],
    ['explicit plus sign', '+1'],
    ['Infinity literal', 'Infinity'],
    ['NaN literal', 'NaN'],
  ])(
    'fails closed without resetting the window when Redis holds a %s auth-failure counter',
    async (_label, rawValue) => {
      const redis = new FakeRedis();
      const logger = new FakeLogger();
      const clientIp = '203.0.113.10';
      const key = `aihub:v1:authfail:${clientIp}`;
      redis.values.set(key, rawValue);
      redis.expirations.set(key, 180);

      const counter = new RedisAuthFailureCounter('', redis, logger);
      const { repository, authenticator } = createAuthHarness(counter);
      const beforeUnavailable = await redisUnavailableCount(
        'auth_failure_counter',
      );

      await expect(counter.get(clientIp)).resolves.toBe(
        Number.MAX_SAFE_INTEGER,
      );
      await expect(
        authenticator.authenticate({
          value: generateOrganizationApiKey(new Date()).raw,
          environment: 'production' as const,
          clientIp,
        }),
      ).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        httpStatus: 429,
        retryAfterMs: 300_000,
      });
      expect(repository.findByHash).not.toHaveBeenCalled();

      // A malformed key attempt must not overwrite or reset the 5-minute Redis window.
      await expect(
        authenticator.authenticate({
          value: 'not-a-key',
          environment: 'production' as const,
          clientIp,
        }),
      ).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        httpStatus: 429,
      });
      expect(redis.values.get(key)).toBe(rawValue);
      expect(redis.expirations.get(key)).toBe(180);
      await expect(counter.get(clientIp)).resolves.toBe(
        Number.MAX_SAFE_INTEGER,
      );

      expect(logger.warnings).toHaveLength(1);
      expect(JSON.stringify(logger.warnings)).not.toContain(rawValue);
      expect(JSON.stringify(logger.warnings)).not.toContain(clientIp);
      expect(
        await redisUnavailableCount('auth_failure_counter'),
      ).toBeGreaterThan(beforeUnavailable);
    },
  );

  it.each([
    ['zero', '0', 'UNAUTHORIZED', 1],
    ['below threshold', String(AUTH_FAILURE_LIMIT - 2), 'UNAUTHORIZED', 1],
    [
      'reaches threshold on this failure',
      String(AUTH_FAILURE_LIMIT - 1),
      'RATE_LIMITED',
      1,
    ],
    ['at threshold', String(AUTH_FAILURE_LIMIT), 'RATE_LIMITED', 0],
    ['above threshold', String(AUTH_FAILURE_LIMIT + 1), 'RATE_LIMITED', 0],
  ] as const)(
    'preserves threshold semantics for a valid %s Redis auth-failure counter',
    async (_label, rawValue, expectedCode, expectedRepoCalls) => {
      const redis = new FakeRedis();
      const clientIp = '203.0.113.10';
      redis.values.set(`aihub:v1:authfail:${clientIp}`, rawValue);
      redis.expirations.set(`aihub:v1:authfail:${clientIp}`, 300);

      const counter = new RedisAuthFailureCounter('', redis);
      const { repository, authenticator } = createAuthHarness(counter);

      await expect(counter.get(clientIp)).resolves.toBe(Number(rawValue));
      await expect(
        authenticator.authenticate({
          value: generateOrganizationApiKey(new Date()).raw,
          environment: 'production' as const,
          clientIp,
        }),
      ).rejects.toMatchObject({ code: expectedCode });
      expect(repository.findByHash).toHaveBeenCalledTimes(expectedRepoCalls);
    },
  );

  it('still authenticates a positive-cached key when the Redis auth-failure counter is malformed', async () => {
    const redis = new FakeRedis();
    const clientIp = '203.0.113.10';
    redis.values.set(`aihub:v1:authfail:${clientIp}`, '9'.repeat(401));
    redis.expirations.set(`aihub:v1:authfail:${clientIp}`, 300);

    const counter = new RedisAuthFailureCounter('', redis);
    const { repository, authenticator } = createAuthHarness(counter, record);

    await expect(
      authenticator.authenticate({
        value: generateOrganizationApiKey(new Date()).raw,
        environment: 'development' as const,
        clientIp,
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });
    expect(repository.findByHash).not.toHaveBeenCalled();
  });
});
