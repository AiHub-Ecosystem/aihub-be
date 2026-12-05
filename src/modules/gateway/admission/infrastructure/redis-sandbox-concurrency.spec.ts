import { RedisConcurrencyLimiter } from './redis-concurrency-limiter';

it('passes configured Sandbox concurrency limits to the atomic Redis gate', async () => {
  const evalScript = jest.fn(async (..._args: (string | number)[]) => 1);
  const limiter = new RedisConcurrencyLimiter(
    { eval: evalScript },
    undefined,
    Math.random,
    { organizationLimit: 2, environmentLimit: 7 },
  );
  const decision = await limiter.acquire({
    organizationId: 'org_customer',
    requestId: 'sandbox-configured',
    environment: 'sandbox',
    maxConcurrent: 99,
  });
  try {
    expect(decision.allowed).toBe(true);
    expect(evalScript.mock.calls[0]?.slice(5, 7)).toEqual(['2', '7']);
  } finally {
    if (decision.allowed) await decision.lease.release();
    await limiter.onModuleDestroy();
  }
});
