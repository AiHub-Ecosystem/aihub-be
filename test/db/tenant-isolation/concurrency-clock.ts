import {
  type RedisConcurrencyClient,
  RedisConcurrencyLimiter,
} from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';

export function concurrencyClock(
  client: RedisConcurrencyClient,
  start: number,
): {
  limiter: RedisConcurrencyLimiter;
  evalAtClock: RedisConcurrencyClient['eval'];
  advanceTo: (elapsed: number) => Promise<PromiseSettledResult<number>[]>;
} {
  const pending: Promise<number>[] = [];
  const evalAtClock: RedisConcurrencyClient['eval'] = async (
    script,
    count,
    ...args
  ) => {
    const time = Date.now();
    return client.eval(
      script.replace(
        "redis.call('TIME')",
        `{${Math.floor(time / 1000)}, ${(time % 1000) * 1000}}`,
      ),
      count,
      ...args,
    );
  };

  return {
    limiter: new RedisConcurrencyLimiter({
      eval: async (script, count, ...args) => {
        const result = evalAtClock(script, count, ...args);
        pending.push(result);
        return result;
      },
    }),
    evalAtClock,
    async advanceTo(elapsed: number) {
      const target = start + elapsed;
      const replies: PromiseSettledResult<number>[] = [];
      await Promise.allSettled(pending.splice(0));
      while (Date.now() < target) {
        // Flush real I/O before a clock step can cross the fixture client's
        // 1s command timeout, including leases acquired off the renewal grid.
        await jest.advanceTimersByTimeAsync(Math.min(500, target - Date.now()));
        replies.push(...(await Promise.allSettled(pending.splice(0))));
      }
      return replies;
    },
  };
}
