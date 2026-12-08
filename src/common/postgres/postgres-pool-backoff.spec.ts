import {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  BREAKER_COOLDOWN_MS,
  PoolStarvationBreaker,
  isRetryableConnectError,
  nextBackoffMs,
} from './postgres-pool-backoff';

describe('decorrelated jitter backoff', () => {
  it('draws the first wait from [base, base*3]', () => {
    expect(nextBackoffMs(0, () => 0)).toBe(BACKOFF_BASE_MS);
    expect(nextBackoffMs(0, () => 0.999999)).toBe(30);
  });

  it('bases the upper bound on the previous wait, capped', () => {
    // previous 40 ms → upper 120, but the cap holds it at 100.
    expect(nextBackoffMs(40, () => 0.999999)).toBe(BACKOFF_CAP_MS);
    expect(nextBackoffMs(40, () => 0)).toBe(BACKOFF_BASE_MS);
    expect(nextBackoffMs(20, () => 0.999999)).toBe(60);
  });

  it('never schedules a zero wait', () => {
    for (let previous = 0; previous <= 200; previous += 50) {
      expect(nextBackoffMs(previous, () => 0.5)).toBeGreaterThan(0);
    }
  });
});

describe('retryable connection errors', () => {
  it.each([
    [undefined, true],
    ['ECONNREFUSED', true],
    ['ECONNRESET', true],
    ['ETIMEDOUT', true],
    ['08006', true],
    ['53300', true],
    ['57P01', true],
    ['28P01', false],
    ['23505', false],
    ['42P01', false],
  ])('classifies %s as retryable=%s', (code, expected) => {
    const error =
      code === undefined
        ? new Error('socket gone')
        : Object.assign(new Error('x'), { code });
    expect(isRetryableConnectError(error)).toBe(expected);
  });
});

describe('pool starvation breaker', () => {
  let state: string | undefined;
  let now: number;
  const onChange = (next: string) => {
    state = next;
  };

  beforeEach(() => {
    state = undefined;
    now = 1_000;
  });

  function breaker(): PoolStarvationBreaker {
    return new PoolStarvationBreaker(
      onChange,
      () => now,
      () => 0,
    );
  }

  /** Admits a checkout and returns its generation, failing the test if shed. */
  function admit(b: PoolStarvationBreaker): number {
    const generation = b.admit();
    if (generation === undefined) throw new Error('expected an admission');
    return generation;
  }

  it('stays closed while failures are below the threshold', () => {
    const b = breaker();
    for (let i = 0; i < 4; i += 1) {
      expect(b.failure(admit(b))).toBe(false);
    }
    expect(state).toBeUndefined();
  });

  it('opens after the threshold and sheds until the cooldown ends', () => {
    const b = breaker();
    for (let i = 0; i < 4; i += 1) {
      b.failure(admit(b));
    }
    expect(b.failure(admit(b))).toBe(true);
    expect(state).toBe('open');
    expect(b.admit()).toBeUndefined();

    now += BREAKER_COOLDOWN_MS - 1;
    expect(b.admit()).toBeUndefined();

    now += 1;
    admit(b);
    expect(state).toBe('half_open');
    // One probe at a time while half-open.
    expect(b.admit()).toBeUndefined();
  });

  it('closes again when the probe succeeds and reopens when it fails', () => {
    const b = breaker();
    for (let i = 0; i < 5; i += 1) {
      b.failure(admit(b));
    }
    now += BREAKER_COOLDOWN_MS + 1;
    b.success(admit(b));
    expect(state).toBe('closed');
    admit(b);

    for (let i = 0; i < 5; i += 1) {
      b.failure(admit(b));
    }
    expect(state).toBe('open');
  });

  it('ignores a success admitted before the breaker opened', () => {
    const b = breaker();
    const stale = admit(b);
    for (let i = 0; i < 5; i += 1) b.failure(admit(b));
    expect(state).toBe('open');

    // The stale checkout may still serve its caller, but it cannot close the
    // breaker or erase the current generation's evidence.
    b.success(stale);
    expect(state).toBe('open');
    expect(b.admit()).toBeUndefined();
  });

  it('ignores stale failures while open, during a probe and after recovery', () => {
    const b = breaker();
    const stale = admit(b);
    for (let i = 0; i < 5; i += 1) b.failure(admit(b));

    // While open and while the probe is pending, the stale failure is inert.
    expect(b.failure(stale)).toBe(false);
    now += BREAKER_COOLDOWN_MS;
    const probe = admit(b);
    expect(b.failure(stale)).toBe(false);
    expect(state).toBe('half_open');
    expect(b.admit()).toBeUndefined();

    // A successful probe closes the current generation; the stale failure
    // still cannot open it again.
    b.success(probe);
    expect(state).toBe('closed');
    expect(b.failure(stale)).toBe(false);
    expect(state).toBe('closed');
  });

  it('ignores a stale success during the current generation failure streak', () => {
    const b = breaker();
    const stale = admit(b);
    for (let i = 0; i < 5; i += 1) b.failure(admit(b));
    now += BREAKER_COOLDOWN_MS;
    b.success(admit(b));

    // Four current failures, then a stale success: it must not reset the
    // streak, so the fifth current failure still opens the breaker.
    for (let i = 0; i < 4; i += 1) {
      expect(b.failure(admit(b))).toBe(false);
    }
    b.success(stale);
    expect(state).toBe('closed');
    expect(b.failure(admit(b))).toBe(true);
    expect(state).toBe('open');
  });

  it('resets current closed-generation failures only on current success', () => {
    const current = breaker();
    for (let count = 0; count < 4; count += 1) current.failure(admit(current));
    current.success(admit(current));
    for (let count = 0; count < 4; count += 1) {
      expect(current.failure(admit(current))).toBe(false);
    }
    expect(current.failure(admit(current))).toBe(true);
  });

  it('ignores earlier probe outcomes across another recovery cycle', () => {
    const current = breaker();
    for (let count = 0; count < 5; count += 1) current.failure(admit(current));
    now += BREAKER_COOLDOWN_MS;
    const expiredProbe = admit(current);
    expect(current.failure(expiredProbe)).toBe(true);
    now += BREAKER_COOLDOWN_MS;
    const nextProbe = admit(current);
    current.success(expiredProbe);
    expect(current.failure(expiredProbe)).toBe(false);
    expect(current.admit()).toBeUndefined();
    expect(state).toBe('half_open');
    current.success(nextProbe);
    expect(state).toBe('closed');
    for (let count = 0; count < 4; count += 1) current.failure(admit(current));
    current.success(expiredProbe);
    expect(current.failure(admit(current))).toBe(true);
  });
});
