import { AppError } from '@/common/errors/app-error';
import { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import {
  VALID_KEY,
  activeRecord,
  createAuthenticator,
  rejectedAuthCount,
} from '../../../../../../test/support/identity/api-key-authenticator.spec-support';
import {
  API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT,
  isApiKeyFormat,
} from './api-key-authenticator';

describe('ApiKeyAuthenticator', () => {
  it('accepts only the prefixed 256-bit base62 credential shape', () => {
    expect(isApiKeyFormat(VALID_KEY)).toBe(true);
    expect(isApiKeyFormat(`aihub_sk_${'A'.repeat(42)}`)).toBe(false);
    expect(isApiKeyFormat(`other_sk_${'A'.repeat(43)}`)).toBe(false);
    expect(isApiKeyFormat(`aihub_sk_${'!'.repeat(43)}`)).toBe(false);
  });

  it('hashes, looks up, validates, and returns effective organization identity', async () => {
    const before = await rejectedAuthCount();
    const { authenticator, repository, cache } = createAuthenticator();

    await expect(
      authenticator.authenticate({
        value: VALID_KEY,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      }),
    ).resolves.toEqual({
      organizationId: 'org_acme',
      apiKeyId: 'ak_backend',
      environment: 'production' as const,
      scopes: ['writing.grade'],
      rateLimitRpm: 600,
      maxConcurrent: 20,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
      allowedEnvironments: ['development', 'production'],
    });

    expect(repository.calls).toBe(1);
    expect(cache.setCalls).toBe(1);
    expect(await rejectedAuthCount()).toBe(before);
  });

  it('revalidates a stored session key through the Production cache and fresh Sandbox path', async () => {
    const production = createAuthenticator();
    const hash = hashApiKey(VALID_KEY);
    const credential = {
      hash,
      environment: 'production' as const,
    };
    await production.authenticator.authenticateByHash(credential);
    await production.authenticator.authenticateByHash(credential);
    expect(production.repository.calls).toBe(1);
    expect(production.cache.setCalls).toBe(1);

    const sandbox = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    await sandbox.authenticator.authenticateByHash({
      ...credential,
      environment: 'sandbox' as const,
    });
    await sandbox.authenticator.authenticateByHash({
      ...credential,
      environment: 'sandbox' as const,
    });
    expect(sandbox.repository.calls).toBe(2);
    expect(sandbox.failures.sandboxLookups).toBe(0);
    expect(sandbox.failures.uncachedLookups).toBe(2);
    expect(sandbox.failures.getCalls).toBe(0);
    expect(sandbox.failures.recordFailureCalls).toBe(0);
  });

  it.each([
    [
      'revoked key',
      { ...activeRecord, status: 'revoked' as const },
      'UNAUTHORIZED',
    ],
    [
      'suspended Organization',
      { ...activeRecord, organizationStatus: 'suspended' as const },
      'FORBIDDEN',
    ],
    [
      'changed Environment binding',
      { ...activeRecord, allowedEnvironments: ['sandbox'] },
      'ENVIRONMENT_NOT_ALLOWED',
    ],
    [
      'removed Writing entitlement',
      { ...activeRecord, scopes: ['writing.exercise'], entitlements: [] },
      'missing-writing-scope',
    ],
  ] as const)(
    'ignores a positive Production cache hit when durable state is %s',
    async (_name, durableRecord, outcome) => {
      const { authenticator, repository, cache } =
        createAuthenticator(durableRecord);
      cache.value = {
        ...activeRecord,
        scopes: ['writing.exercise'],
        entitlements: ['writing'],
      };
      const credential = {
        hash: hashApiKey(VALID_KEY),
        environment: 'production' as const,
        forceFresh: true as const,
      };
      const result = await authenticator.authenticateByHash(credential).then(
        (authenticated) => ({
          kind: 'authenticated' as const,
          scopes: authenticated.scopes,
        }),
        (error: unknown) => ({
          kind: 'refused' as const,
          code: error instanceof AppError ? error.code : undefined,
        }),
      );
      const expected =
        outcome === 'missing-writing-scope'
          ? { kind: 'authenticated', scopes: [] }
          : { kind: 'refused', code: outcome };
      expect(result).toEqual(expected);
      expect(cache.getCalls).toBe(0);
      expect(repository.calls).toBe(1);
    },
  );

  it('does not spend Sandbox key or IP failure budgets across many session calls', async () => {
    const sandbox = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    const credential = {
      hash: hashApiKey(VALID_KEY),
      environment: 'sandbox' as const,
    };

    for (let index = 0; index < 50; index += 1) {
      await sandbox.authenticator.authenticateByHash(credential);
    }

    expect(sandbox.repository.calls).toBe(50);
    expect(sandbox.failures.uncachedLookups).toBe(50);
    expect(sandbox.failures.sandboxLookups).toBe(0);
    expect(sandbox.failures.getCalls).toBe(0);
    expect(sandbox.failures.recordFailureCalls).toBe(0);
  });

  it('returns a retryable lookup refusal without consuming the Sandbox key budget', async () => {
    const sandbox = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    sandbox.failures.uncachedLookupAllowed = false;

    await expect(
      sandbox.authenticator.authenticateByHash({
        hash: hashApiKey(VALID_KEY),
        environment: 'sandbox',
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 45_000 });
    expect(sandbox.failures.sandboxLookups).toBe(0);
    expect(sandbox.failures.getCalls).toBe(0);
    expect(sandbox.failures.recordFailureCalls).toBe(0);
  });

  it('does not record repeated failures for a revoked Sandbox key', async () => {
    const before = await rejectedAuthCount();
    const sandbox = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
      status: 'revoked',
    });
    const credential = {
      hash: hashApiKey(VALID_KEY),
      environment: 'sandbox' as const,
    };

    for (let index = 0; index < 25; index += 1) {
      await expect(
        sandbox.authenticator.authenticateByHash(credential),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }

    expect(await rejectedAuthCount()).toBe(before + 25);
    expect(sandbox.failures.sandboxLookups).toBe(0);
    expect(sandbox.failures.getCalls).toBe(0);
    expect(sandbox.failures.recordFailureCalls).toBe(0);
    expect(sandbox.failures.failures).toBe(0);
  });

  it.each([
    { name: 'unknown', record: null, code: 'UNAUTHORIZED' },
    {
      name: 'revoked',
      record: { ...activeRecord, status: 'revoked' as const },
      code: 'UNAUTHORIZED',
    },
    {
      name: 'expired',
      record: { ...activeRecord, expiresAt: new Date(0) },
      code: 'UNAUTHORIZED',
    },
    {
      name: 'suspended Organization',
      record: { ...activeRecord, organizationStatus: 'suspended' as const },
      code: 'FORBIDDEN',
    },
    {
      name: 'disallowed Environment',
      record: { ...activeRecord, allowedEnvironments: ['production'] },
      code: 'ENVIRONMENT_NOT_ALLOWED',
    },
  ])(
    'revalidates the stored key when it is $name without IP counters',
    async ({ record, code }) => {
      const before = await rejectedAuthCount();
      const sandbox = createAuthenticator(record);
      await expect(
        sandbox.authenticator.authenticateByHash({
          hash: hashApiKey(VALID_KEY),
          environment: 'sandbox',
        }),
      ).rejects.toMatchObject({ code });
      expect(await rejectedAuthCount()).toBe(before + 1);
      expect(sandbox.failures.getCalls).toBe(0);
      expect(sandbox.failures.recordFailureCalls).toBe(0);
      expect(sandbox.failures.sandboxLookups).toBe(0);
    },
  );

  it('dispatches last-used touches once per minute, then resumes after the window', async () => {
    let now = new Date('2026-11-19T12:00:00.000Z');
    const { authenticator, repository } = createAuthenticator(
      activeRecord,
      () => now,
    );
    const credentials = {
      value: VALID_KEY,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    };

    await authenticator.authenticate(credentials);
    now = new Date(now.getTime() + 59_999);
    await authenticator.authenticate(credentials);
    expect(repository.touchCalls).toBe(1);

    now = new Date(now.getTime() + 1);
    await authenticator.authenticate(credentials);
    expect(repository.touchCalls).toBe(2);
  });

  it('does not evict a live window at capacity; admits overflow after expiry', async () => {
    let now = new Date('2026-11-19T12:00:00.000Z');
    const { authenticator, repository, cache } = createAuthenticator(
      activeRecord,
      () => now,
    );

    for (
      let index = 0;
      index < API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT;
      index += 1
    ) {
      repository.record = { ...activeRecord, apiKeyId: `ak_${index}` };
      cache.value = undefined;
      await authenticator.authenticate({
        value: `aihub_sk_${String(index).padStart(43, 'A')}`,
        environment: 'production' as const,
        clientIp: '203.0.113.10',
      });
    }
    expect(repository.touchCalls).toBe(API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT);

    repository.record = { ...activeRecord, apiKeyId: 'ak_overflow' };
    cache.value = undefined;
    await authenticator.authenticate({
      value: `aihub_sk_${'A'.repeat(42)}1`,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    });
    expect(repository.touchCalls).toBe(API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT);

    now = new Date(now.getTime() + 59_999);
    repository.record = { ...activeRecord, apiKeyId: 'ak_0' };
    cache.value = repository.record;
    await authenticator.authenticate({
      value: `aihub_sk_${'A'.repeat(42)}0`,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    });
    expect(repository.touchCalls).toBe(API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT);

    now = new Date(now.getTime() + 1);
    await authenticator.authenticate({
      value: `aihub_sk_${'A'.repeat(42)}0`,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    });
    expect(repository.touchCalls).toBe(
      API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT + 1,
    );

    repository.record = { ...activeRecord, apiKeyId: 'ak_overflow' };
    cache.value = repository.record;
    await authenticator.authenticate({
      value: `aihub_sk_${'A'.repeat(42)}1`,
      environment: 'production' as const,
      clientIp: '203.0.113.10',
    });
    expect(repository.touchCalls).toBe(
      API_KEY_LAST_USED_TOUCH_TRACKING_LIMIT + 2,
    );
  });
});
