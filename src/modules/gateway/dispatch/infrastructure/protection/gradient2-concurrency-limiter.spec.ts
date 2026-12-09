import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  GRADIENT2_DEFAULT_CONFIG,
  Gradient2ConcurrencyLimiter,
  Gradient2Limit,
} from './gradient2-concurrency-limiter';

describe('Gradient2Limit', () => {
  it('keeps the seeded limit while the origin is app-limited', () => {
    const limit = new Gradient2Limit();

    for (let sample = 0; sample < 12; sample += 1) {
      limit.onSample(1_000, 0);
    }

    expect(limit.getLimit()).toBe(10);
    expect(limit.getRttMinMs()).toBe(1_000);
  });

  it('grows toward the documented maximum on flat RTT under load', () => {
    const limit = new Gradient2Limit();
    for (let sample = 0; sample < 12; sample += 1) {
      limit.onSample(100, 0);
    }

    for (let sample = 0; sample < 60; sample += 1) {
      limit.onSample(100, 10);
    }

    expect(limit.getLimit()).toBe(20);
  });

  it('shrinks to the documented minimum on a 1s to 20s provider latency spike', () => {
    const limit = new Gradient2Limit();
    for (let sample = 0; sample < 12; sample += 1) {
      limit.onSample(1_000, 0);
    }

    for (let sample = 0; sample < 4; sample += 1) {
      limit.onSample(20_000, 10);
    }
    expect(limit.getLimit()).toBeLessThan(10);

    for (let sample = 0; sample < 200; sample += 1) {
      limit.onSample(20_000, 10);
    }
    expect(limit.getLimit()).toBe(2);
  });

  it('decays the baseline RTT when latency recovers after sustained load', () => {
    const limit = new Gradient2Limit();
    for (let sample = 0; sample < 12; sample += 1) {
      limit.onSample(20_000, 0);
      limit.onSample(20_000, 0);
    }

    limit.onSample(1_000, 10);
    expect(limit.getRttMinMs()).toBe(18_939);
  });
  it('stays pinned at minLimit through 2000+ sustained degraded samples', () => {
    const limit = new Gradient2Limit();
    for (let sample = 0; sample < 12; sample += 1) {
      limit.onSample(1_000, 0);
    }
    for (let sample = 0; sample < 200; sample += 1) {
      limit.onSample(20_000, 10);
    }
    expect(limit.getLimit()).toBe(2);

    for (let sample = 0; sample < 2_000; sample += 1) {
      limit.onSample(20_000, 2);
      expect(limit.getLimit()).toBe(2);
    }
  });

  it('initializes its baseline during warmup under saturated healthy load', () => {
    const limit = new Gradient2Limit();

    for (let sample = 0; sample < 100; sample += 1) {
      limit.onSample(100, 10);
    }

    expect(limit.getLimit()).toBe(20);
    expect(limit.getRttMinMs()).toBe(100);
  });

  it('recovers after a cold start at saturated degraded latency', () => {
    const limit = new Gradient2Limit();

    for (let sample = 0; sample < 500; sample += 1) {
      limit.onSample(20_000, 10);
    }
    expect(limit.getLimit()).toBe(20);

    for (let sample = 0; sample < 2_000; sample += 1) {
      limit.onSample(1_000, 10);
    }

    expect(limit.getLimit()).toBe(20);
    expect(limit.getRttMinMs()).toBeLessThanOrEqual(1_100);
  });

  it('recovers baseline and scales back to maxLimit when latency normalizes', () => {
    const limit = new Gradient2Limit();
    for (let sample = 0; sample < 12; sample += 1) {
      limit.onSample(1_000, 0);
    }
    for (let sample = 0; sample < 500; sample += 1) {
      limit.onSample(20_000, 10);
    }
    expect(limit.getLimit()).toBe(2);

    for (let sample = 0; sample < 2_000; sample += 1) {
      limit.onSample(1_000, 10);
    }
    expect(limit.getLimit()).toBe(20);
    expect(limit.getRttMinMs()).toBeLessThanOrEqual(1_100);
  });

  it('ignores non-finite and negative RTT samples while accepting zero RTT', () => {
    const limit = new Gradient2Limit();
    limit.onSample(100, 0);

    limit.onSample(Number.NaN, 10);
    limit.onSample(Number.POSITIVE_INFINITY, 10);
    limit.onSample(-1, 10);

    expect(limit.getRttAvgMs()).toBe(100);
    expect(limit.getRttMinMs()).toBe(100);
    expect(limit.getLimit()).toBe(10);

    limit.onSample(0, 0);
    expect(limit.getRttAvgMs()).toBe(0);
    expect(limit.getRttMinMs()).toBe(50);
  });

  it('uses exact warmup, EWMA window, half-load, and 2x recovery boundaries', () => {
    const fastWindow = { ...GRADIENT2_DEFAULT_CONFIG, longWindow: 3 };
    const limit = new Gradient2Limit(fastWindow);
    for (let sample = 0; sample < 10; sample += 1) {
      limit.onSample(100, 0);
    }

    // 11th sample leaves warmup and uses EWMA factor = 2 / (3 + 1) = 0.5.
    limit.onSample(1_000, 0);
    expect(limit.getRttMinMs()).toBe(550);

    // At exactly inFlight === estimatedLimit / 2 (5), low-load baseline refresh
    // is off and load-based limit adjustment runs.
    const boundary = new Gradient2Limit(fastWindow);
    for (let sample = 0; sample < 10; sample += 1) {
      boundary.onSample(100, 0);
    }
    boundary.onSample(1_000, 5);
    expect(boundary.getRttMinMs()).toBe(100);
    expect(boundary.getLimit()).toBe(9);

    // Exact 2x ratio after EWMA (longRtt 300 -> 200 vs rttMs 100) must not apply 0.95 decay.
    const ratio = new Gradient2Limit(fastWindow);
    for (let sample = 0; sample < 10; sample += 1) {
      ratio.onSample(300, 0);
    }
    ratio.onSample(100, 10);
    expect(ratio.getRttMinMs()).toBe(200);
  });
});

describe('Gradient2ConcurrencyLimiter', () => {
  it('admits up to the seeded limit and fast-fails excess per origin', () => {
    const limiter = new Gradient2ConcurrencyLimiter();

    const admitted = Array.from({ length: 10 }, () =>
      limiter.tryAcquire('https://ai-writing.test'),
    );

    expect(admitted).toEqual(Array.from({ length: 10 }, () => true));
    expect(limiter.tryAcquire('https://ai-writing.test')).toBe(false);
    expect(limiter.tryAcquire('https://ai-speaking.test')).toBe(true);
  });

  it('releases a slot, records its RTT sample, and admits again', () => {
    const limiter = new Gradient2ConcurrencyLimiter();
    for (let sample = 0; sample < 12; sample += 1) {
      expect(limiter.tryAcquire('https://ai-writing.test')).toBe(true);
      limiter.release('https://ai-writing.test', 150);
    }
    for (let request = 0; request < 10; request += 1) {
      expect(limiter.tryAcquire('https://ai-writing.test')).toBe(true);
    }

    limiter.release('https://ai-writing.test', 150);

    expect(
      limiter
        .snapshot()
        .find((sample) => sample.origin === 'https://ai-writing.test'),
    ).toMatchObject({ limit: 10, inFlight: 9, rttMinMs: 150, rttAvgMs: 150 });
    expect(limiter.tryAcquire('https://ai-writing.test')).toBe(true);
  });

  it('ignores releases for an origin it never admitted', () => {
    const limiter = new Gradient2ConcurrencyLimiter();

    limiter.release('https://unknown.test', 100);

    expect(limiter.snapshot()).toEqual([]);
  });

  it('shrinks the admitted concurrency after a simulated provider latency spike', () => {
    const origin = 'https://spike.test';
    const limiter = new Gradient2ConcurrencyLimiter();

    for (let request = 0; request < 12; request += 1) {
      limiter.tryAcquire(origin);
    }
    for (let request = 0; request < 12; request += 1) {
      limiter.release(origin, 1_000);
    }
    const beforeSpike = limiter.snapshot()[0]?.limit ?? 0;

    for (let request = 0; request < 12; request += 1) {
      limiter.tryAcquire(origin);
    }
    for (let request = 0; request < 12; request += 1) {
      limiter.release(origin, 20_000);
    }
    const afterSpike = limiter.snapshot()[0]?.limit ?? 0;

    expect(afterSpike).toBeLessThan(beforeSpike);
    expect(afterSpike).toBeGreaterThanOrEqual(2);
  });

  it('keeps the floor across saturated batches with degraded RTTs', () => {
    const origin = 'https://saturated.test';
    const limiter = new Gradient2ConcurrencyLimiter();
    for (let sample = 0; sample < 12; sample += 1) {
      expect(limiter.tryAcquire(origin)).toBe(true);
      limiter.release(origin, 1_000);
    }

    let reachedFloor = false;
    let driftedAfterFloor = false;
    for (let batch = 0; batch < 2_000; batch += 1) {
      let acquired = 0;
      while (limiter.tryAcquire(origin)) acquired += 1;
      for (let request = 0; request < acquired; request += 1) {
        limiter.release(origin, 2_000);
      }
      const currentLimit = limiter.snapshot()[0]?.limit;
      driftedAfterFloor ||= reachedFloor && currentLimit !== 2;
      reachedFloor ||= currentLimit === 2;
    }

    expect(reachedFloor).toBe(true);
    expect(driftedAfterFloor).toBe(false);
    expect(limiter.snapshot()[0]?.limit).toBe(2);
  });

  it('records each refused admission in the limit-dropped metric', async () => {
    const limiter = new Gradient2ConcurrencyLimiter();

    for (let request = 0; request < 10; request += 1) {
      expect(limiter.tryAcquire('https://drop.test')).toBe(true);
    }
    expect(limiter.tryAcquire('https://drop.test', false)).toBe(false);
    expect(limiter.tryAcquire('https://drop.test')).toBe(false);

    expect(await getMetrics()).toContain(
      'aihub_downstream_limit_dropped_total{origin="https://drop.test"} 1',
    );
  });

  it('registers the concurrency metrics source by default and skips registration when disabled', async () => {
    const registered = new Gradient2ConcurrencyLimiter();
    expect(registered.limitOf('https://registered-source.test')).toBe(10);
    expect(await getMetrics()).toContain(
      'aihub_downstream_concurrency_limit{origin="https://registered-source.test"} 10',
    );

    const unregistered = new Gradient2ConcurrencyLimiter(
      GRADIENT2_DEFAULT_CONFIG,
      false,
    );
    unregistered.tryAcquire('https://unregistered-source.test');
    const metrics = await getMetrics();
    expect(metrics).toContain('https://registered-source.test');
    expect(metrics).not.toContain('https://unregistered-source.test');
  });

  it('tracks saturation across partial releases, resets on idle, and counts queued demand at full load', () => {
    const origin = 'https://saturation.test';
    const limiter = new Gradient2ConcurrencyLimiter(
      { ...GRADIENT2_DEFAULT_CONFIG, longWindow: 3 },
      false,
    );
    for (let sample = 0; sample < 10; sample += 1) {
      limiter.tryAcquire(origin);
      limiter.release(origin, 100);
    }

    // Extra release while idle must be ignored.
    limiter.release(origin, 999);
    expect(limiter.snapshot()[0]).toMatchObject({ inFlight: 0, rttAvgMs: 100 });

    // Unsaturated low-load release updates baseline upward.
    limiter.tryAcquire(origin);
    limiter.release(origin, 1_000);
    expect(limiter.snapshot()[0]?.rttMinMs).toBe(550);

    // Saturating locks baseline refresh until all slots drain back to zero.
    const clean = new Gradient2ConcurrencyLimiter(
      { ...GRADIENT2_DEFAULT_CONFIG, longWindow: 3 },
      false,
    );
    for (let sample = 0; sample < 10; sample += 1) {
      clean.tryAcquire(origin);
      clean.release(origin, 100);
    }
    for (let slot = 0; slot < 10; slot += 1) {
      expect(clean.tryAcquire(origin)).toBe(true);
    }
    for (let slot = 0; slot < 9; slot += 1) {
      clean.release(origin, 100);
    }
    clean.release(origin, 1_000);
    expect(clean.snapshot()[0]).toMatchObject({ inFlight: 0, rttMinMs: 100 });

    // Once drained, saturation clears and low-load release refreshes baseline again.
    clean.tryAcquire(origin);
    clean.release(origin, 1_000);
    expect(clean.snapshot()[0]?.rttMinMs).toBe(550);

    // Queued demand counts as full-limit load even when only one slot was held.
    const beforeQueued = clean.limitOf(origin);
    for (let sample = 0; sample < 2; sample += 1) {
      clean.tryAcquire(origin);
      clean.release(origin, 20_000, true);
    }
    expect(clean.limitOf(origin)).toBeLessThan(beforeQueued);
  });
});
