import {
  CONCURRENCY_RENEWAL_INTERVAL_MS,
  type RedisConcurrencyClient,
  RedisConcurrencyLimiter,
} from '@/modules/gateway/infrastructure/redis-concurrency-limiter';

export function concurrencyClock(
  client: RedisConcurrencyClient,
  start: number,
): {
  limiter: RedisConcurrencyLimiter;
  evalAtClock: RedisConcurrencyClient['eval'];
  advanceTo: (elapsed: number) => Promise<void>;
} {
  const pending: Promise<number>[] = [];
  let nextRenewal = start + CONCURRENCY_RENEWAL_INTERVAL_MS;
  const evalAtClock: RedisConcurrencyClient['eval'] = (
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
      eval: (script, count, ...args) => {
        const result = evalAtClock(script, count, ...args);
        pending.push(result);
        return result;
      },
    }),
    evalAtClock,
    async advanceTo(elapsed: number) {
      const target = start + elapsed;
      while (Date.now() < target) {
        // Stop at the renewal tick so real Redis I/O can finish before the
        // fake clock advances past its command timeout. Acquires used across
        // multiple ticks start on this same clock grid.
        const next = Math.min(nextRenewal, target);
        await jest.advanceTimersByTimeAsync(next - Date.now());
        await Promise.allSettled(pending.splice(0));
        if (next === nextRenewal)
          nextRenewal += CONCURRENCY_RENEWAL_INTERVAL_MS;
      }
    },
  };
}
