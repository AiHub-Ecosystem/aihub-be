import { RedisConcurrencyLimiter } from './redis-concurrency-limiter';

describe('concurrency permit renewal', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('continues renewing through drain and stops when release starts', async () => {
    const evalScript = jest.fn(async () => 1);
    const limiter = new RedisConcurrencyLimiter({ eval: evalScript });
    const permit = await limiter.acquire({
      organizationId: 'org_renewal',
      requestId: 'req_renewal',
      maxConcurrent: 1,
    });
    if (!permit.allowed) throw new Error('permit refused');

    try {
      await limiter.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(29_999);
      expect(evalScript).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(evalScript).toHaveBeenCalledTimes(2);
    } finally {
      await permit.lease.release();
    }

    await jest.advanceTimersByTimeAsync(60_000);
    expect(evalScript).toHaveBeenCalledTimes(3);
  });

  it('retries an unavailable renewal, then stops on confirmed permit loss', async () => {
    const evalScript = jest.fn(async () => 1);
    evalScript
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValueOnce(0);
    const warn = jest.fn();
    const limiter = new RedisConcurrencyLimiter(
      { eval: evalScript },
      { warn, log: jest.fn() },
    );
    const permit = await limiter.acquire({
      organizationId: 'org_renewal',
      requestId: 'req_renewal',
      maxConcurrent: 1,
    });
    if (!permit.allowed) throw new Error('permit refused');

    try {
      await jest.advanceTimersByTimeAsync(30_000);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'redis_degraded',
          seam: 'concurrency',
        }),
      );
      await jest.advanceTimersByTimeAsync(30_000);
      expect(warn).toHaveBeenCalledWith({ event: 'concurrency_permit_lost' });
      await jest.advanceTimersByTimeAsync(60_000);
      expect(evalScript).toHaveBeenCalledTimes(3);
    } finally {
      await permit.lease.release();
    }
  });

  it('does not overlap renewals or schedule another after release races a reply', async () => {
    const pending = Promise.withResolvers<number>();
    const evalScript = jest.fn(async () => 1);
    evalScript
      .mockResolvedValueOnce(1)
      .mockImplementationOnce(() => pending.promise);
    const limiter = new RedisConcurrencyLimiter({ eval: evalScript });
    const permit = await limiter.acquire({
      organizationId: 'org_renewal',
      requestId: 'req_renewal',
      maxConcurrent: 1,
    });
    if (!permit.allowed) throw new Error('permit refused');

    try {
      await jest.advanceTimersByTimeAsync(90_000);
      expect(evalScript).toHaveBeenCalledTimes(2);
    } finally {
      await permit.lease.release();
      pending.resolve(1);
    }

    await jest.advanceTimersByTimeAsync(60_000);
    expect(evalScript).toHaveBeenCalledTimes(3);
  });
});
