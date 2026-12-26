import { AppError } from '@/common/errors/app-error';
import {
  VALID_KEY,
  activeRecord,
  createAuthenticator,
  rejectedAuthCount,
} from '../../../../../../test/support/identity/api-key-authenticator.spec-support';
import { ApiKeyAuthenticator } from './api-key-authenticator';
import type { ApiKeyRecord } from './api-key-authenticator.port';

describe('ApiKeyAuthenticator', () => {
  it('rejects a missing or malformed key without touching the database', async () => {
    const before = await rejectedAuthCount();
    const { authenticator, repository, failures } = createAuthenticator();

    const error = await authenticator
      .authenticate({
        value: 'not-a-key',
        environment: 'development' as const,
        clientIp: '203.0.113.10',
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('UNAUTHORIZED');
    expect(repository.calls).toBe(0);
    expect(failures.failures).toBe(1);
    expect(await rejectedAuthCount()).toBe(before + 1);
  });

  it('counts and logs a cross-environment key refusal as an auth failure', async () => {
    const before = await rejectedAuthCount();
    const { authenticator, failures, environmentRefusals } =
      createAuthenticator({
        ...activeRecord,
        allowedEnvironments: ['production'],
      });

    const error = await authenticator
      .authenticate({
        value: VALID_KEY,
        environment: 'development' as const,
        clientIp: '203.0.113.10',
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('ENVIRONMENT_NOT_ALLOWED');
    expect(failures.failures).toBe(1);
    expect(environmentRefusals).toEqual(['ak_backend']);
    expect(await rejectedAuthCount()).toBe(before + 1);
  });

  it.each([
    ['sandbox key on production', ['sandbox'], 'production'],
    ['production key on sandbox', ['production'], 'sandbox'],
  ] as const)(
    'rejects a %s and records the authentication failure',
    async (_label, allowedEnvironments, requestEnvironment) => {
      const { authenticator, failures } = createAuthenticator({
        ...activeRecord,
        allowedEnvironments,
      });

      await expect(
        authenticator.authenticate({
          value: VALID_KEY,
          environment: requestEnvironment,
          clientIp: '203.0.113.10',
        }),
      ).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_ALLOWED' });
      expect(failures.failures).toBe(1);
    },
  );

  it('rejects revoked and expired keys as unauthorized credentials', async () => {
    const before = await rejectedAuthCount();
    const revoked = createAuthenticator({ ...activeRecord, status: 'revoked' });
    await expect(
      revoked.authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const expired = createAuthenticator({
      ...activeRecord,
      expiresAt: new Date('2026-09-06T00:00:00.000Z'),
    });
    const expiredAuthenticator = new ApiKeyAuthenticator(
      expired.repository,
      expired.cache,
      expired.failures,
      () => new Date('2026-09-07T00:00:00.000Z'),
    );
    await expect(
      expiredAuthenticator.authenticate({
        value: VALID_KEY,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(await rejectedAuthCount()).toBe(before + 2);
  });

  it('denies suspended organizations without counting them as invalid keys', async () => {
    const before = await rejectedAuthCount();
    const { authenticator, failures } = createAuthenticator({
      ...activeRecord,
      organizationStatus: 'suspended',
    });

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(failures.failures).toBe(0);
    expect(await rejectedAuthCount()).toBe(before + 1);
  });

  it('caches a negative lookup and rejects it without repeated Postgres queries', async () => {
    const { authenticator, repository, cache } = createAuthenticator(null);
    const credentials = {
      value: VALID_KEY,
      environment: 'development' as const,
      clientIp: '203.0.113.10',
    };

    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      {
        code: 'UNAUTHORIZED',
      },
    );
    await expect(authenticator.authenticate(credentials)).rejects.toMatchObject(
      {
        code: 'UNAUTHORIZED',
      },
    );

    expect(repository.calls).toBe(1);
    expect(cache.missCalls).toBe(1);
  });

  it('shares an ordinary Postgres lookup between concurrent misses for one key', async () => {
    const { authenticator, repository, failures } = createAuthenticator();
    let releaseLookup: ((record: ApiKeyRecord | null) => void) | undefined;
    let markLookupStarted: (() => void) | undefined;
    const lookupStarted = new Promise<void>((resolve) => {
      markLookupStarted = resolve;
    });
    const lookup = new Promise<ApiKeyRecord | null>((resolve) => {
      releaseLookup = resolve;
    });
    repository.findByHash = () => {
      repository.calls += 1;
      markLookupStarted?.();
      return lookup;
    };
    const credentials = {
      value: VALID_KEY,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    };

    const first = authenticator.authenticate(credentials);
    await lookupStarted;
    const second = authenticator.authenticate(credentials);
    releaseLookup?.(activeRecord);

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(repository.calls).toBe(1);
    expect(failures.uncachedLookups).toBe(1);
  });
});
