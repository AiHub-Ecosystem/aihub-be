import type { RedisMeteringClient } from './redis-metering.client';
import { RedisQuotaCounter } from './redis-quota-counter';
import { RedisQuotaSeeder } from './redis-quota-seed';

class InterleaveRedis implements RedisMeteringClient {
  readonly values = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();

  async eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    const key = String(args[0]);
    const spend = String(args[1]);
    const digest = String(args[2]);
    if (numberOfKeys === 1) {
      if (script.includes('SET')) {
        if (this.values.has(key)) return 0;
        this.values.set(key, String(args[1]));
        return 1;
      }
      if (!this.values.has(key)) return -1;
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      return next;
    }
    if (script.includes('SADD')) {
      const members = this.sets.get(spend) ?? new Set<string>();
      if (members.has(digest)) return 0;
      members.add(digest);
      this.sets.set(spend, members);
      if (!this.values.has(key)) return -1;
      const next = Number(this.values.get(key)) + 1;
      this.values.set(key, String(next));
      return next;
    }
    const members = this.sets.get(spend) ?? new Set<string>();
    if (!members.delete(digest)) return 0;
    const value = Number(this.values.get(key) ?? '0');
    return value > 0 ? value - 1 : 0;
  }

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<string | null> {
    this.values.set(key, value);
    return 'OK';
  }

  async quit(): Promise<unknown> {
    return 'OK';
  }
}

describe('quota seed interleaving (#918)', () => {
  it('counts a finalize that lands between the durable read and SET NX', async () => {
    const redis = new InterleaveRedis();
    const now = () => new Date('2026-12-22T10:00:00.000Z');
    const key = 'aihub:v1:quota:org_acme:2026-12';
    let releaseDurableRead!: () => void;
    const paused = new Promise<void>((resolve) => {
      releaseDurableRead = resolve;
    });
    const source = {
      billableCount: jest.fn(async () => {
        await paused;
        return 1;
      }),
    };
    const seeder = new RedisQuotaSeeder(redis, source);
    const counter = new RedisQuotaCounter(redis, now, undefined, seeder);

    const rebuild = counter.read({ organizationId: 'org_acme' });
    await Promise.resolve(); // seeder now awaits `paused` before SET NX
    const finalize = counter.increment({
      organizationId: 'org_acme',
      requestId: 'req_interleaved',
    });
    releaseDurableRead();
    await Promise.all([rebuild, finalize]);

    expect(redis.values.get(key)).toBe('2');
    expect(source.billableCount).toHaveBeenCalledTimes(1);
  });
});
