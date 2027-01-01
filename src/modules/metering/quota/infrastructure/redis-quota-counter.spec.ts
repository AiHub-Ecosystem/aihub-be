import { getMetrics } from '@/common/observability/metrics/metrics';
import { FakeLogger } from '../../../../../test/support/redis/fake-logger.spec-support';
import {
  QUOTA_SPEND_MAX_MEMBERS,
  RedisQuotaCounter,
  type RedisQuotaCounterClient,
} from './redis-quota-counter';

const SPEND_CAPACITY_METRIC =
  'aihub_quota_spend_idempotency_capacity_reached_total';

async function spendCapacityReached(): Promise<number> {
  const sample = (await getMetrics())
    .split('\n')
    .find((line) => line.startsWith(`${SPEND_CAPACITY_METRIC} `));
  return sample === undefined
    ? 0
    : Number(sample.slice(SPEND_CAPACITY_METRIC.length + 1));
}

class FakeRedis implements RedisQuotaCounterClient {
  readonly values = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();
  readonly expiries = new Map<string, number>();
  readonly reads: string[] = [];
  failAfterIncrement = false;
  afterGet: (() => void) | undefined;

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    if (numberOfKeys === 1) {
      const key = String(args[0]);
      if (!this.values.has(key)) return -1;
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      return next;
    }
    if (numberOfKeys !== 2) throw new Error('unexpected quota script');
    const key = String(args[0]);
    const spend = String(args[1]);
    const digest = String(args[2]);
    const ttl = String(args[3]);
    const maxMembers = Number(args[4]);
    const members = this.sets.get(spend) ?? new Set<string>();
    if (script.includes('SADD')) {
      if (members.has(digest)) return 0;
      if (members.size >= maxMembers) return -2;
      members.add(digest);
      this.sets.set(spend, members);
      this.expiries.set(spend, Number(ttl));
      if (!this.values.has(key)) return -1;
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      if (this.failAfterIncrement)
        throw new Error('redis result was ambiguous');
      return next;
    }
    if (script.includes('SREM')) {
      if (!members.delete(digest)) return 0;
      const value = Number(this.values.get(key) ?? '0');
      if (value <= 0) return 0;
      const next = value - 1;
      this.values.set(key, String(next));
      return next;
    }
    if (!this.values.has(key)) return -1;
    const next = Number(this.values.get(key)) + 1;
    this.values.set(key, String(next));
    if (this.failAfterIncrement) throw new Error('redis result was ambiguous');
    return next;
  }

  async get(key: string): Promise<string | null> {
    this.reads.push(key);
    const value = this.values.get(key) ?? null;
    this.afterGet?.();
    return value;
  }

  async quit(): Promise<'OK'> {
    return 'OK';
  }
}

class FailingRedis implements RedisQuotaCounterClient {
  eval(): Promise<number> {
    return Promise.reject(new Error('redis down'));
  }

  get(): Promise<string | null> {
    return Promise.reject(new Error('redis down'));
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}

/** Rebuilds a lost counter from a durable count, as RedisQuotaSeeder does. */
function seederFor(redis: FakeRedis, durable: number) {
  return {
    seed: jest.fn(async (organizationId: string, at: Date) => {
      const month = at.toISOString().slice(0, 7);
      redis.values.set(
        `aihub:v1:quota:${organizationId}:${month}`,
        String(durable),
      );
    }),
  };
}

describe('RedisQuotaCounter', () => {
  let current = new Date('2026-09-16T21:00:00.000Z');
  const now = () => new Date(current.getTime());

  beforeEach(() => {
    current = new Date('2026-09-16T21:00:00.000Z');
  });

  it('reads a UTC organization-month key', async () => {
    const redis = new FakeRedis();
    redis.values.set('aihub:v1:quota:org_acme:2026-09', '4');
    const counter = new RedisQuotaCounter(redis, now);

    await expect(counter.read({ organizationId: 'org_acme' })).resolves.toBe(4);
    expect(redis.reads).toEqual(['aihub:v1:quota:org_acme:2026-09']);
  });

  it('never reads a missing counter as zero usage', async () => {
    const counter = new RedisQuotaCounter(new FakeRedis(), now);

    await expect(counter.read({ organizationId: 'org_lost' })).rejects.toThrow(
      'Redis quota counter is missing',
    );
  });

  it('rebuilds a missing counter from durable usage before reading it', async () => {
    const redis = new FakeRedis();
    const seeder = seederFor(redis, 37);
    const counter = new RedisQuotaCounter(redis, now, undefined, seeder);

    await expect(counter.read({ organizationId: 'org_lost' })).resolves.toBe(
      37,
    );
    expect(seeder.seed).toHaveBeenCalledWith('org_lost', now());
  });

  it('uses the captured quota month when Redis crosses a month before seeding', async () => {
    const redis = new FakeRedis();
    const admittedAt = new Date('2026-10-31T23:59:59.999Z');
    const seeder = seederFor(redis, 37);
    redis.afterGet = () => {
      current = new Date('2026-11-01T00:00:00.000Z');
    };
    const counter = new RedisQuotaCounter(redis, now, undefined, seeder);

    await expect(
      counter.read({ organizationId: 'org_lost', occurredAt: admittedAt }),
    ).resolves.toBe(37);

    expect(seeder.seed).toHaveBeenCalledWith('org_lost', admittedAt);
    expect(redis.reads).toEqual([
      'aihub:v1:quota:org_lost:2026-10',
      'aihub:v1:quota:org_lost:2026-10',
    ]);
  });

  it('treats the quota as unverified when the rebuild fails', async () => {
    const counter = new RedisQuotaCounter(new FakeRedis(), now, undefined, {
      seed: async () => Promise.reject(new Error('db down')),
    });

    await expect(counter.read({ organizationId: 'org_lost' })).rejects.toThrow(
      'db down',
    );
  });

  it.each(['', '-1', '1.5', 'NaN', '9007199254740992'])(
    'rejects an invalid Redis counter value %s',
    async (value) => {
      const redis = new FakeRedis();
      redis.values.set('aihub:v1:quota:org_acme:2026-09', value);
      const counter = new RedisQuotaCounter(redis, now);

      await expect(
        counter.read({ organizationId: 'org_acme' }),
      ).rejects.toThrow('Redis quota counter value is invalid');
    },
  );

  it('increments an existing billable counter', async () => {
    const redis = new FakeRedis();
    redis.values.set('aihub:v1:quota:org_acme:2026-09', '9');
    const counter = new RedisQuotaCounter(redis, now);

    await counter.increment({
      organizationId: 'org_acme',
      requestId: 'req_existing',
    });

    expect(redis.values.get('aihub:v1:quota:org_acme:2026-09')).toBe('10');
  });

  it('increments the event month when completion crosses a month boundary', async () => {
    const redis = new FakeRedis();
    redis.values.set('aihub:v1:quota:org_acme:2026-10', '9');
    redis.values.set('aihub:v1:quota:org_acme:2026-11', '2');
    const counter = new RedisQuotaCounter(redis, now);

    await counter.increment({
      organizationId: 'org_acme',
      requestId: 'req_cross_month',
      occurredAt: new Date('2026-10-31T23:59:59.000Z'),
    });

    expect(redis.values).toEqual(
      new Map([
        ['aihub:v1:quota:org_acme:2026-10', '10'],
        ['aihub:v1:quota:org_acme:2026-11', '2'],
      ]),
    );
  });

  it('does not restart a missing counter at one', async () => {
    const redis = new FakeRedis();
    const counter = new RedisQuotaCounter(redis, now);

    await expect(
      counter.increment({ organizationId: 'org_lost', requestId: 'req_lost' }),
    ).rejects.toThrow('Redis quota counter is missing');
    expect(redis.values.size).toBe(0);
  });

  it('keeps the organization counter across adapter instances and starts each month from durable usage', async () => {
    const redis = new FakeRedis();
    const seeder = seederFor(redis, 0);
    const first = new RedisQuotaCounter(redis, now, undefined, seeder);

    await expect(first.read({ organizationId: 'org_acme' })).resolves.toBe(0);
    await first.increment({
      organizationId: 'org_acme',
      requestId: 'req_first',
    });

    const restarted = new RedisQuotaCounter(redis, now, undefined, seeder);
    await expect(restarted.read({ organizationId: 'org_acme' })).resolves.toBe(
      1,
    );

    current = new Date('2026-10-01T00:00:00.000Z');
    await expect(restarted.read({ organizationId: 'org_acme' })).resolves.toBe(
      0,
    );
  });

  // The month segment is built from a zero-based month plus one, so December
  // is the only value that has to carry into the next year. A key that read
  // `2026-13` would make January start on a count December had already spent.
  it('rolls the month key from December into January', async () => {
    const redis = new FakeRedis();
    const counter = new RedisQuotaCounter(
      redis,
      now,
      undefined,
      seederFor(redis, 0),
    );

    current = new Date('2026-12-31T23:59:59.000Z');
    await counter.read({ organizationId: 'org_acme' });
    await counter.increment({
      organizationId: 'org_acme',
      requestId: 'req_existing',
    });

    current = new Date('2027-01-01T00:00:01.000Z');
    await expect(counter.read({ organizationId: 'org_acme' })).resolves.toBe(0);
    expect([...redis.values.entries()]).toEqual([
      ['aihub:v1:quota:org_acme:2026-12', '1'],
      ['aihub:v1:quota:org_acme:2027-01', '0'],
    ]);
  });

  it('reports an ambiguous increment result after the atomic mutation', async () => {
    const redis = new FakeRedis();
    redis.values.set('aihub:v1:quota:org_acme:2026-09', '0');
    redis.failAfterIncrement = true;
    const logger = new FakeLogger();
    const counter = new RedisQuotaCounter(redis, now, logger);

    await expect(
      counter.increment({ organizationId: 'org_acme', requestId: 'req_fail' }),
    ).rejects.toThrow('redis result was ambiguous');

    expect(redis.values.get('aihub:v1:quota:org_acme:2026-09')).toBe('1');
    expect(logger.warnings).toHaveLength(1);
  });

  it('counts one request once and reports repeats as already counted', async () => {
    const redis = new FakeRedis();
    redis.values.set('aihub:v1:quota:org_acme:2026-09', '4');
    const counter = new RedisQuotaCounter(redis, now);
    const spend = { organizationId: 'org_acme', requestId: 'req_1' };

    await expect(counter.increment(spend)).resolves.toBe('counted');
    await expect(counter.increment(spend)).resolves.toBe('already');
    await expect(
      counter.increment({ ...spend, requestId: 'req_2' }),
    ).resolves.toBe('counted');
    expect(redis.values.get('aihub:v1:quota:org_acme:2026-09')).toBe('6');
    expect(redis.sets.get('aihub:v1:quota-spent:org_acme:2026-09')?.size).toBe(
      2,
    );
  });

  it('seeds a missing counter after claiming and still counts the request', async () => {
    const redis = new FakeRedis();
    const seeder = seederFor(redis, 7);
    const counter = new RedisQuotaCounter(redis, now, undefined, seeder);

    await expect(
      counter.increment({ organizationId: 'org_lost', requestId: 'req_1' }),
    ).resolves.toBe('counted');
    expect(seeder.seed).toHaveBeenCalledWith('org_lost', now());
    expect(redis.values.get('aihub:v1:quota:org_lost:2026-09')).toBe('8');
  });

  it('keeps a claim when the seed fails so a retry cannot double count', async () => {
    const redis = new FakeRedis();
    const counter = new RedisQuotaCounter(redis, now, undefined, {
      seed: async () => Promise.reject(new Error('db down')),
    });
    const spend = { organizationId: 'org_lost', requestId: 'req_1' };

    await expect(counter.increment(spend)).rejects.toThrow('db down');
    expect(redis.sets.get('aihub:v1:quota-spent:org_lost:2026-09')?.size).toBe(
      1,
    );
  });

  it('bounds failed-seed claims and keeps the set saturated through durable recovery', async () => {
    const redis = new FakeRedis();
    const spendKey = 'aihub:v1:quota-spent:org_lost:2026-09';
    redis.sets.set(
      spendKey,
      new Set(
        Array.from(
          { length: QUOTA_SPEND_MAX_MEMBERS - 2 },
          (_, index) => `existing-${index}`,
        ),
      ),
    );
    let seedingAvailable = false;
    const seeder = {
      seed: jest.fn(async (organizationId: string, at: Date) => {
        if (!seedingAvailable) throw new Error('db down');
        const month = at.toISOString().slice(0, 7);
        redis.values.set(
          `aihub:v1:quota:${organizationId}:${month}`,
          String(QUOTA_SPEND_MAX_MEMBERS + 2),
        );
      }),
    };
    const counter = new RedisQuotaCounter(redis, now, undefined, seeder);
    const first = { organizationId: 'org_lost', requestId: 'req_1' };
    const second = { organizationId: 'org_lost', requestId: 'req_2' };
    const overflow = { organizationId: 'org_lost', requestId: 'req_overflow' };
    const capacityBefore = await spendCapacityReached();

    await expect(counter.increment(first)).rejects.toThrow('db down');
    await expect(counter.increment(second)).rejects.toThrow('db down');
    await expect(counter.increment(second)).resolves.toBe('already');
    expect(redis.sets.get(spendKey)?.size).toBe(QUOTA_SPEND_MAX_MEMBERS);
    await expect(counter.increment(overflow)).rejects.toThrow(
      'Redis quota spend idempotency capacity reached',
    );
    expect(redis.sets.get(spendKey)?.size).toBe(QUOTA_SPEND_MAX_MEMBERS);

    seedingAvailable = true;
    await expect(counter.read({ organizationId: 'org_lost' })).resolves.toBe(
      QUOTA_SPEND_MAX_MEMBERS + 2,
    );
    await expect(counter.increment(second)).resolves.toBe('already');
    await expect(counter.increment(overflow)).rejects.toThrow(
      'Redis quota spend idempotency capacity reached',
    );
    expect(redis.values.get('aihub:v1:quota:org_lost:2026-09')).toBe(
      String(QUOTA_SPEND_MAX_MEMBERS + 2),
    );
    expect(redis.sets.get(spendKey)?.size).toBe(QUOTA_SPEND_MAX_MEMBERS);
    expect(await spendCapacityReached()).toBe(capacityBefore + 2);
  });

  it('releases only a claimed request and never drops below zero', async () => {
    const redis = new FakeRedis();
    redis.values.set('aihub:v1:quota:org_acme:2026-09', '1');
    const counter = new RedisQuotaCounter(redis, now);
    const spend = { organizationId: 'org_acme', requestId: 'req_1' };

    await counter.increment(spend);
    await counter.release(spend);
    await counter.release(spend);

    expect(redis.values.get('aihub:v1:quota:org_acme:2026-09')).toBe('1');
    expect(redis.sets.get('aihub:v1:quota-spent:org_acme:2026-09')?.size).toBe(
      0,
    );
  });

  it('logs one outage and one recovery, then can report a later outage', async () => {
    const logger = new FakeLogger();
    const failing = new FailingRedis();
    const healthy = new FakeRedis();
    healthy.values.set('aihub:v1:quota:org_acme:2026-09', '0');
    let current: RedisQuotaCounterClient = failing;
    const counter = new RedisQuotaCounter(
      {
        eval: (...args) => current.eval(...args),
        get: (key) => current.get(key),
        quit: () => current.quit(),
      },
      now,
      logger,
    );

    await expect(counter.read({ organizationId: 'org_acme' })).rejects.toThrow(
      'redis down',
    );
    await expect(counter.read({ organizationId: 'org_acme' })).rejects.toThrow(
      'redis down',
    );
    expect(logger.warnings).toHaveLength(1);

    current = healthy;
    await expect(counter.read({ organizationId: 'org_acme' })).resolves.toBe(0);
    expect(logger.logs).toHaveLength(1);

    current = failing;
    await expect(
      counter.increment({ organizationId: 'org_acme', requestId: 'req_fail' }),
    ).rejects.toThrow('redis down');
    expect(logger.warnings).toHaveLength(2);
  });

  it('treats an absent Redis client as unavailable', async () => {
    const counter = new RedisQuotaCounter(undefined, now);

    await expect(counter.read({ organizationId: 'org_acme' })).rejects.toThrow(
      'Redis quota counter is unavailable',
    );
    await expect(
      counter.increment({ organizationId: 'org_acme', requestId: 'req_fail' }),
    ).rejects.toThrow('Redis quota counter is unavailable');
  });
});
