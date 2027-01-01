import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deployedEnvironment } from '../../test/support/config/runtime-configuration.spec-support';
import {
  RuntimeConfigurationError,
  getRuntimeConnectionConfiguration,
  loadRuntimeConfiguration,
} from './runtime-configuration';

describe('runtime configuration', () => {
  it('enables the Writing practice preview only with complete Sandbox configuration', () => {
    const settings = {
      ...deployedEnvironment,
      NODE_ENV: 'production',
      AIHUB_SANDBOX_HOST: 'sandbox.test.invalid',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
      AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS:
        'org_wispace_qa,org_partner_qa',
      AIHUB_SANDBOX_WRITING_PRACTICE_URL: 'https://writing-dev.test.invalid',
      AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE: join(
        tmpdir(),
        'preview-token',
      ),
    } as const;

    expect(loadRuntimeConfiguration(settings)).toMatchObject({
      AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS:
        settings.AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS,
      AIHUB_SANDBOX_WRITING_PRACTICE_URL:
        settings.AIHUB_SANDBOX_WRITING_PRACTICE_URL,
      AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE:
        settings.AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE,
    });
    expect(
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS: '',
      }),
    ).toMatchObject({
      AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS: undefined,
      AIHUB_SANDBOX_WRITING_PRACTICE_URL:
        settings.AIHUB_SANDBOX_WRITING_PRACTICE_URL,
    });
    expect(() =>
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      }),
    ).toThrow('AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS');
    expect(() =>
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS: 'org_wispace_qa,*',
      }),
    ).toThrow('AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS');
    expect(() =>
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE: '',
      }),
    ).toThrow('AIHUB_SANDBOX_WRITING_PRACTICE_TOKEN_FILE');
    expect(() =>
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_SANDBOX_WRITING_PRACTICE_URL: 'http://writing-dev.test.invalid',
      }),
    ).toThrow('AIHUB_SANDBOX_WRITING_PRACTICE_URL');
  });

  it('allows explicit standard credential reuse only for the Writing dev origin in Sandbox', () => {
    const settings = {
      ...deployedEnvironment,
      NODE_ENV: 'production',
      AIHUB_SANDBOX_HOST: 'sandbox.test.invalid',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
      AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID: 'org_wispace_qa',
      AIHUB_SANDBOX_WRITING_PRACTICE_URL:
        'https://dev-api-ielts-writing.aihubproduction.com',
      AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN: 'true',
    } as const;
    expect(loadRuntimeConfiguration(settings)).toMatchObject({
      AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN: true,
    });
    expect(() =>
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_SANDBOX_WRITING_PRACTICE_URL: 'https://writing-dev.test.invalid',
      }),
    ).toThrow('AIHUB_SANDBOX_WRITING_PRACTICE_URL');
    expect(() =>
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      }),
    ).toThrow('AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID');
  });

  it('applies declared defaults and parses scalar values', () => {
    const config = loadRuntimeConfiguration({
      NODE_ENV: 'test',
      AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
      AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
      AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
      AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
      AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
      PORT: '4312',
      AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
    });

    expect(config.PORT).toBe(4312);
    expect(config.AIHUB_ALLOW_UNAUTHENTICATED_DEV).toBe(true);
    expect(config.UV_THREADPOOL_SIZE).toBe(4);
    expect(config.AIHUB_AUTH_ARGON2_MAX_CONCURRENCY).toBe(2);
    expect(config.AIHUB_QUOTA_SCRUBBER_INTERVAL_MS).toBe(300_000);
    expect(config.AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_ABS).toBe(0);
    expect(config.AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_PERCENT).toBe(5);
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.SEAWEEDFS_ENDPOINT_URL).toBe('https://s3.wispace.app');
    expect(config.SEAWEEDFS_REGION).toBe('us-east-1');
    expect(config.AIHUB_DATABASE_POOLER_ENABLED).toBe(false);
    expect(config.AIHUB_POSTGRES_ADMISSION_CONNECTIONS).toBeUndefined();
    expect(config.AIHUB_WRITING_EMBED_SESSIONS_ENABLED).toBe(false);
  });

  it('decodes the optional identity-cache HMAC key at the configuration boundary', () => {
    const key = Buffer.alloc(32, 3).toString('base64url');
    const previous = process.env['AIHUB_IDENTITY_CACHE_HMAC_KEY'];
    process.env['AIHUB_IDENTITY_CACHE_HMAC_KEY'] = key;
    try {
      const connection = getRuntimeConnectionConfiguration();
      expect(connection.identityCacheHmacKey).toEqual(Buffer.alloc(32, 3));
    } finally {
      if (previous === undefined)
        delete process.env['AIHUB_IDENTITY_CACHE_HMAC_KEY'];
      else process.env['AIHUB_IDENTITY_CACHE_HMAC_KEY'] = previous;
    }
  });

  it('rejects a malformed identity-cache HMAC key without exposing it', () => {
    const malformed = 'not-a-valid-key';
    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        ...deployedEnvironment,
        NODE_ENV: 'test',
        AIHUB_IDENTITY_CACHE_HMAC_KEY: malformed,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    expect((caught as RuntimeConfigurationError).variableNames).toContain(
      'AIHUB_IDENTITY_CACHE_HMAC_KEY',
    );
    expect(JSON.stringify(caught)).not.toContain(malformed);
  });

  it('accepts the optional Avatar staging bucket override', () => {
    expect(
      loadRuntimeConfiguration({
        NODE_ENV: 'test',
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
        SEAWEEDFS_USER_ASSET_STAGING_BUCKET: 'private-assets-test',
      }).SEAWEEDFS_USER_ASSET_STAGING_BUCKET,
    ).toBe('private-assets-test');
  });

  it('requires approved per-role pool caps when PgBouncer runtime routing is enabled', () => {
    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        NODE_ENV: 'test',
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
        AIHUB_DATABASE_POOLER_ENABLED: 'true',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    expect((caught as RuntimeConfigurationError).variableNames).toEqual(
      expect.arrayContaining([
        'AIHUB_POSTGRES_POOL_MAX_RUNTIME',
        'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE',
        'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ',
        'AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET',
      ]),
    );
  });

  it('requires explicit role caps before enabling the admission reservation', () => {
    expect(() =>
      loadRuntimeConfiguration({
        ...deployedEnvironment,
        AIHUB_POSTGRES_ADMISSION_CONNECTIONS: '2',
        AIHUB_POSTGRES_POOL_MAX_RUNTIME: '',
        AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE: '',
        AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ: '',
        AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET: '',
      }),
    ).toThrow('AIHUB_POSTGRES_POOL_MAX_RUNTIME');
  });

  it('parses an explicit admission reservation with its existing role budgets', () => {
    const settings = {
      ...deployedEnvironment,
      AIHUB_POSTGRES_ADMISSION_CONNECTIONS: '2',
      AIHUB_POSTGRES_POOL_MAX_RUNTIME: '4',
      AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE: '3',
      AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ: '2',
      AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET: '1',
    };
    expect(
      loadRuntimeConfiguration(settings).AIHUB_POSTGRES_ADMISSION_CONNECTIONS,
    ).toBe(2);
    expect(() =>
      loadRuntimeConfiguration({
        ...settings,
        AIHUB_POSTGRES_ADMISSION_CONNECTIONS: '1.5',
      }),
    ).toThrow('AIHUB_POSTGRES_ADMISSION_CONNECTIONS');
  });
});
