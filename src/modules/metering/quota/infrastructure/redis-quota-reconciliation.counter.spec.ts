import { quotaKeyForMonth } from '@/modules/metering/quota/application/quota-key';
import {
  InvalidQuotaReconciliationCounterError,
  QuotaReconciliationCounterUnavailableError,
} from '@/modules/metering/quota/application/quota-reconciliation.port';
import { QUOTA_TTL_SECONDS } from './redis-quota-counter';
import {
  RedisQuotaReconciliationCounter,
  type RedisQuotaReconciliationEvalClient,
} from './redis-quota-reconciliation.counter';

class FakeRedis implements RedisQuotaReconciliationEvalClient {
  readonly values = new Map<string, string>();
  readonly calls: Array<{
    readonly key: string;
    readonly value: string;
    readonly mode: 'EX';
    readonly seconds: number;
  }> = [];
  result: string | null = 'OK';
  readFailure: Error | undefined;
  writeFailure: Error | undefined;
  /** Runs before the next eval, to model a concurrent increment. */
  beforeEval: (() => void) | undefined;

  async get(key: string): Promise<string | null> {
    if (this.readFailure !== undefined) throw this.readFailure;
    return this.values.get(key) ?? null;
  }

  async set(
    key: string,
    value: string,
    mode: 'EX',
    seconds: number,
  ): Promise<string | null> {
    if (this.writeFailure !== undefined) throw this.writeFailure;
    this.calls.push({ key, value, mode, seconds });
    if (this.result === 'OK') {
      this.values.set(key, value);
    }
    return this.result;
  }

  async quit(): Promise<'OK'> {
    return 'OK';
  }

  async eval(
    _script: string,
    _numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    this.beforeEval?.();
    const [key, value, ttl] = args;
    if (typeof key !== 'string' || typeof value !== 'string') {
      throw new Error('unexpected eval arguments');
    }
    const current = this.values.get(key);
    if (current !== undefined && Number(current) > Number(value)) return 0;
    this.values.set(key, value);
    this.calls.push({
      key,
      value,
      mode: 'EX',
      seconds: Number(ttl),
    });
    return 1;
  }
}

describe('RedisQuotaReconciliationCounter', () => {
  it('reads the current canonical count and treats a missing key as zero', async () => {
    const redis = new FakeRedis();
    const counter = new RedisQuotaReconciliationCounter(redis);
    const request = { organizationId: 'org_alpha', month: '2026-09' };

    await expect(counter.read(request)).resolves.toBe(0);
    redis.values.set(
      quotaKeyForMonth(request.organizationId, request.month),
      '4',
    );
    await expect(counter.read(request)).resolves.toBe(4);
  });

  it.each(['not-a-number', '', '-1', '1.5', '01', '9007199254740992'])(
    'rejects invalid count %s',
    async (value) => {
      const redis = new FakeRedis();
      const counter = new RedisQuotaReconciliationCounter(redis);
      redis.values.set(quotaKeyForMonth('org_alpha', '2026-09'), value);

      await expect(
        counter.read({ organizationId: 'org_alpha', month: '2026-09' }),
      ).rejects.toBeInstanceOf(InvalidQuotaReconciliationCounterError);
    },
  );

  it.each([
    'Command timed out',
    'LOADING Redis is loading',
    'CLUSTERDOWN unavailable',
  ])(
    'classifies an unavailable read without retaining the raw error: %s',
    async (message) => {
      const redis = new FakeRedis();
      redis.readFailure = Object.assign(new Error(message), {
        name: message.startsWith('Command') ? 'Error' : 'ReplyError',
      });
      await expect(
        new RedisQuotaReconciliationCounter(redis).read({
          organizationId: 'org_a',
          month: '2026-09',
        }),
      ).rejects.toBeInstanceOf(QuotaReconciliationCounterUnavailableError);
    },
  );

  it('classifies a wrong-type key as an invalid counter', async () => {
    const redis = new FakeRedis();
    redis.readFailure = Object.assign(new Error('WRONGTYPE wrong value type'), {
      name: 'ReplyError',
    });
    await expect(
      new RedisQuotaReconciliationCounter(redis).read({
        organizationId: 'org_a',
        month: '2026-09',
      }),
    ).rejects.toBeInstanceOf(InvalidQuotaReconciliationCounterError);
  });

  it('classifies a server-wide write failure as unavailable', async () => {
    const redis = new FakeRedis();
    redis.writeFailure = Object.assign(new Error('READONLY replica'), {
      name: 'ReplyError',
    });
    await expect(
      new RedisQuotaReconciliationCounter(redis).overwrite({
        organizationId: 'org_a',
        month: '2026-09',
        count: 1,
      }),
    ).rejects.toBeInstanceOf(QuotaReconciliationCounterUnavailableError);
  });

  it('overwrites zero with the canonical organization-month key and 40-day TTL', async () => {
    const redis = new FakeRedis();
    const counter = new RedisQuotaReconciliationCounter(redis);

    await counter.overwrite({
      organizationId: 'org_alpha',
      month: '2026-09',
      count: 0,
    });

    expect(redis.values.get(quotaKeyForMonth('org_alpha', '2026-09'))).toBe(
      '0',
    );
    expect(redis.calls).toEqual([
      {
        key: 'aihub:v1:quota:org_alpha:2026-09',
        value: '0',
        mode: 'EX',
        seconds: QUOTA_TTL_SECONDS,
      },
    ]);
  });

  it('is idempotent across adapter instances sharing persistent Redis state', async () => {
    const redis = new FakeRedis();
    const request = {
      organizationId: 'org_alpha',
      month: '2026-09',
      count: 4,
    } as const;

    await new RedisQuotaReconciliationCounter(redis).overwrite(request);
    await new RedisQuotaReconciliationCounter(redis).overwrite(request);

    expect(
      redis.values.get(quotaKeyForMonth(request.organizationId, request.month)),
    ).toBe('4');
  });

  // The admission guard refuses this value, so the overwrite path must refuse it
  // too: a reconciliation that stored a counter the guard would have rejected
  // would leave the two disagreeing about what the same number means.
  it('refuses a count above the largest exactly representable integer', async () => {
    const redis = new FakeRedis();
    const counter = new RedisQuotaReconciliationCounter(redis);

    await expect(
      counter.overwrite({
        organizationId: 'org_alpha',
        month: '2026-09',
        count: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).rejects.toThrow('Redis quota counter value is invalid');
    expect(redis.values.size).toBe(0);
  });

  it('surfaces a failed SET without pretending the key was repaired', async () => {
    const redis = new FakeRedis();
    redis.result = null;
    const counter = new RedisQuotaReconciliationCounter(redis);

    await expect(
      counter.overwrite({
        organizationId: 'org_alpha',
        month: '2026-09',
        count: 1,
      }),
    ).rejects.toThrow('Redis quota counter overwrite failed');
    expect(redis.values.size).toBe(0);
  });

  describe('raiseOnly (the restore path)', () => {
    it('raises a missing counter instead of reading it as zero', async () => {
      const redis = new FakeRedis();
      const counter = new RedisQuotaReconciliationCounter(redis);

      await expect(
        counter.raiseOnly({
          organizationId: 'org_a',
          month: '2026-09',
          count: 3,
        }),
      ).resolves.toBe('raised');
      expect(redis.values.get(quotaKeyForMonth('org_a', '2026-09'))).toBe('3');
    });

    it('never lowers a counter incremented between the read and the write', async () => {
      const redis = new FakeRedis();
      const counter = new RedisQuotaReconciliationCounter(redis);
      const key = quotaKeyForMonth('org_a', '2026-09');
      redis.values.set(key, '2');
      // A request increments after the operator read 2, before the write.
      redis.beforeEval = () => {
        redis.values.set(key, '9');
        redis.beforeEval = undefined;
      };

      await expect(
        counter.raiseOnly({
          organizationId: 'org_a',
          month: '2026-09',
          count: 2,
        }),
      ).resolves.toBe('preserved');
      expect(redis.values.get(key)).toBe('9');
    });
  });
});
