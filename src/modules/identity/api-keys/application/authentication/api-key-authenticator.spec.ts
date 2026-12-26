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

  it('revalidates a stored session key through the existing Production cache and fresh Sandbox path', async () => {
    const production = createAuthenticator();
    const hash = hashApiKey(VALID_KEY);
    const credential = {
      hash,
      environment: 'production',
      clientIp: '203.0.113.10',
    };
    await production.authenticator.authenticate({
      value: VALID_KEY,
      environment: 'production',
      clientIp: credential.clientIp,
    });
    await production.authenticator.authenticateByHash(credential);
    await production.authenticator.authenticateByHash(credential);
    expect(production.repository.calls).toBe(1);

    const sandbox = createAuthenticator({
      ...activeRecord,
      allowedEnvironments: ['sandbox'],
    });
    await sandbox.authenticator.authenticateByHash({
      ...credential,
      environment: 'sandbox',
    });
    await sandbox.authenticator.authenticateByHash({
      ...credential,
      environment: 'sandbox',
    });
    expect(sandbox.repository.calls).toBe(2);
    expect(sandbox.failures.sandboxLookups).toBe(2);
  });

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
