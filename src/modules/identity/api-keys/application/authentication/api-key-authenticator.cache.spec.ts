import {
  VALID_KEY,
  activeRecord,
  createAuthenticator,
} from '../../../../../../test/support/identity/api-key-authenticator.spec-support';
import type { ApiKeyRecord } from './api-key-authenticator.port';

describe('ApiKeyAuthenticator', () => {
  it('does not cache a positive lookup after its pre-lookup deadline', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-19T12:00:00.000Z'));
    try {
      const { authenticator, repository, cache } = createAuthenticator();
      let releaseLookup: ((record: ApiKeyRecord | null) => void) | undefined;
      let markLookupStarted: (() => void) | undefined;
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      repository.findByHash = () => {
        repository.calls += 1;
        markLookupStarted?.();
        return new Promise((resolve) => {
          releaseLookup = resolve;
        });
      };

      const originalFreshUntil = Date.now() + 60_000;
      const authentication = authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      });
      await lookupStarted;
      jest.advanceTimersByTime(60_001);
      releaseLookup?.(activeRecord);

      await expect(authentication).resolves.toMatchObject({
        organizationId: activeRecord.organizationId,
      });
      expect(cache.setFreshUntil).toBe(originalFreshUntil);
      expect(cache.value).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('hands the ticket taken before the lookup to the cache unchanged, so its elapsed deadline survives the durable read', async () => {
    const { authenticator, cache } = createAuthenticator();

    await authenticator.authenticate({
      value: VALID_KEY,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    });

    expect(cache.fillTicketCalls).toBe(1);
    expect(cache.issuedTicket?.elapsedFreshUntil).toBeDefined();
    // Same object, not a rebuilt copy that could drop the elapsed deadline.
    expect(cache.setTicket).toBe(cache.issuedTicket);
  });

  it('rejects a new hash at flight capacity while coalescing an existing hash', async () => {
    const { authenticator, repository, cache } = createAuthenticator();
    const maxFlights = 1_024;
    const pendingLookups: Array<(record: ApiKeyRecord | null) => void> = [];
    let markCapacityReached: (() => void) | undefined;
    const capacityReached = new Promise<void>((resolve) => {
      markCapacityReached = resolve;
    });
    repository.findByHash = () => {
      repository.calls += 1;
      return new Promise((resolve) => {
        pendingLookups.push(resolve);
        if (pendingLookups.length === maxFlights) markCapacityReached?.();
      });
    };
    cache.get = () => Promise.resolve(undefined);
    cache.set = () => Promise.resolve();
    cache.setMiss = () => Promise.resolve();

    const authenticateKey = (index: number) =>
      authenticator.authenticate({
        value: `aihub_sk_${index.toString(36).padStart(43, 'A')}`,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      });
    const requests = Array.from({ length: maxFlights }, (_, index) =>
      authenticateKey(index),
    );
    await capacityReached;

    const overflow = authenticateKey(maxFlights);
    await expect(overflow).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      // The hint is spread over [1 s, 2 s) (#1352).
      retryAfterMs: expect.closeTo(1_499.5, -3) as unknown,
    });
    const sameHash = authenticateKey(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(repository.calls).toBe(maxFlights);

    pendingLookups.forEach((resolve) => resolve(activeRecord));

    await expect(Promise.all([...requests, sameHash])).resolves.toHaveLength(
      maxFlights + 1,
    );
    expect(repository.calls).toBe(maxFlights);
  });

  it('does not coalesce concurrent forceFresh Postgres lookups', async () => {
    const { authenticator, repository, cache } = createAuthenticator();
    const credentials = {
      value: VALID_KEY,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
      forceFresh: true,
    };

    await expect(
      Promise.all([
        authenticator.authenticate(credentials),
        authenticator.authenticate(credentials),
      ]),
    ).resolves.toHaveLength(2);
    expect(repository.calls).toBe(2);
    expect(cache.getCalls).toBe(0);
    expect(cache.fillTicketCalls).toBe(0);
    expect(cache.setCalls).toBe(0);
    expect(cache.missCalls).toBe(0);
  });

  it('bypasses both cache tiers for Sandbox authentication', async () => {
    const { authenticator, repository, cache, failures } = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'sandbox' as const,
        clientIp: '203.0.113.10',
      }),
    ).resolves.toMatchObject({ environment: 'sandbox' as const });

    expect(repository.calls).toBe(1);
    expect(failures.sandboxLookups).toBe(1);
    expect(cache.getCalls).toBe(0);
    expect(cache.fillTicketCalls).toBe(0);
    expect(cache.setCalls).toBe(0);
    expect(cache.missCalls).toBe(0);
  });

  it('serves explicitly cached Sandbox reads without spending lookup budgets', async () => {
    const { authenticator, repository, cache, failures } = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    cache.value = { ...activeRecord, allowedEnvironments: ['sandbox'] };

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'sandbox' as const,
        clientIp: '203.0.113.10',
        forceFresh: false,
      }),
    ).resolves.toMatchObject({ organizationId: 'org_acme' });

    expect(repository.calls).toBe(0);
    expect(failures.sandboxLookups).toBe(0);
    expect(failures.uncachedLookups).toBe(0);
    expect(cache.getCalls).toBe(1);
  });
});
