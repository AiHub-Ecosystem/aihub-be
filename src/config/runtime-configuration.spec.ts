import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RuntimeConfigurationError,
  appConfig,
  getRuntimeConnectionConfiguration,
  loadRuntimeConfiguration,
  runtimeEnvironmentMetadata,
} from './runtime-configuration';

describe('runtime configuration', () => {
  const deployedEnvironment = {
    AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
    AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
    AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
    AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connection-secrets.json',
    AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal-secrets.json',
    DATABASE_URL: 'postgres://fake:fake@db.test.invalid/aihub',
    REDIS_URL: 'redis://redis.test.invalid/0',
    AIHUB_EMAIL_SEND_RATE_REDIS_URL: 'redis://redis.test.invalid/2',
    AIHUB_EMAIL_SEND_RATE_LIMIT: '2',
    AIHUB_EMAIL_SEND_RATE_DURATION_MS: '1000',
    AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL:
      'postgres://budget:fake@db.test.invalid/aihub',
    AIHUB_EMAIL_WAL_DATABASE_URL:
      'postgres://email-wal:fake@db.test.invalid/aihub',
    AIHUB_EMAIL_DAILY_SEND_BUDGET: '80',
    AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
    AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
    AIHUB_PRODUCTION_HOST: 'api.test.invalid',
    AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
    DOWNSTREAM_AI_WRITING_URL: 'https://writing.test.invalid',
    DOWNSTREAM_AI_SPEAKING_URL: 'https://speaking.test.invalid',
    RESEND_FROM: 'no-reply@test.invalid',
    CUSTOMER_WEB_BASE_URL: 'https://customer.test.invalid',
  } as const;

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

  it.each([
    'https://user:password@customer.test.invalid',
    'https://customer.test.invalid/?campaign=welcome',
    'ftp://customer.test.invalid',
  ])(
    'refuses a Customer Web URL the email composer would refuse: %s',
    (customerWebBaseUrl) => {
      const env = {
        NODE_ENV: 'test',
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
      };

      expect(() =>
        loadRuntimeConfiguration({
          ...env,
          CUSTOMER_WEB_BASE_URL: customerWebBaseUrl,
        }),
      ).toThrow(RuntimeConfigurationError);
      expect(
        loadRuntimeConfiguration({
          ...env,
          CUSTOMER_WEB_BASE_URL: 'https://customer.test.invalid/app',
        }).CUSTOMER_WEB_BASE_URL,
      ).toBe('https://customer.test.invalid/app');
    },
  );

  it('requires the Argon2 cap to leave one libuv worker available', () => {
    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        NODE_ENV: 'test',
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
        UV_THREADPOOL_SIZE: '2',
        AIHUB_AUTH_ARGON2_MAX_CONCURRENCY: '2',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    expect((caught as RuntimeConfigurationError).variableNames).toContain(
      'AIHUB_AUTH_ARGON2_MAX_CONCURRENCY',
    );
  });

  it('refuses a self-serve monthly request quota its Int4 column cannot store', () => {
    const base = {
      NODE_ENV: 'test',
      AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
      AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
      AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
      AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
      AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
    } as const;

    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        ...base,
        AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA: '3000000000',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    expect((caught as RuntimeConfigurationError).variableNames).toContain(
      'AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA',
    );

    let overByOne: unknown;
    try {
      loadRuntimeConfiguration({
        ...base,
        AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA: '2147483648',
      });
    } catch (error) {
      overByOne = error;
    }
    expect(overByOne).toBeInstanceOf(RuntimeConfigurationError);

    expect(
      loadRuntimeConfiguration({
        ...base,
        AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA: '2147483647',
      }).AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA,
    ).toBe(2147483647);
  });

  it('requires an explicit trusted-proxy IP literal in every runtime mode', () => {
    const base = {
      NODE_ENV: 'test',
      AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
      AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
      AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
      AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
    } as const;

    for (const mode of ['development', 'test', 'staging', 'production']) {
      for (const value of [undefined, '172.16.7.1/24', 'proxy.internal']) {
        let caught: unknown;
        try {
          loadRuntimeConfiguration({
            ...base,
            NODE_ENV: mode,
            AIHUB_TRUSTED_PROXY_IP: value,
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(RuntimeConfigurationError);
        expect((caught as RuntimeConfigurationError).variableNames).toContain(
          'AIHUB_TRUSTED_PROXY_IP',
        );
      }
    }

    for (const value of ['172.16.7.1', '::1']) {
      expect(
        loadRuntimeConfiguration({
          ...base,
          AIHUB_TRUSTED_PROXY_IP: value,
        }).AIHUB_TRUSTED_PROXY_IP,
      ).toBe(value);
    }
  });

  it('accepts an absolute listen socket path and leaves it unset by default', () => {
    const base = {
      NODE_ENV: 'test',
      AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
      AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
      AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
      AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
      AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
    } as const;
    const absolute = join(tmpdir(), 'aihub.sock');

    expect(loadRuntimeConfiguration(base).AIHUB_LISTEN_SOCKET).toBeUndefined();
    expect(
      loadRuntimeConfiguration({ ...base, AIHUB_LISTEN_SOCKET: '' })
        .AIHUB_LISTEN_SOCKET,
    ).toBeUndefined();
    expect(
      loadRuntimeConfiguration({ ...base, AIHUB_LISTEN_SOCKET: absolute })
        .AIHUB_LISTEN_SOCKET,
    ).toBe(absolute);
    expect(() =>
      loadRuntimeConfiguration({
        ...base,
        AIHUB_LISTEN_SOCKET: 'run/aihub.sock',
      }),
    ).toThrow('AIHUB_LISTEN_SOCKET');
  });

  it('aggregates missing and invalid variable names without their values', () => {
    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        NODE_ENV: 'production',
        AIHUB_RUNTIME_SECRET_SOURCE: 'env',
        AIHUB_USER_ACCESS_ISSUER: 'not a URL',
        PORT: 'not-a-port',
        LOG_LEVEL: 'super-verbose',
        RESEND_API_KEY: 'secret-that-must-not-appear',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    const error = caught as RuntimeConfigurationError;
    expect(error.variableNames).toEqual(
      expect.arrayContaining([
        'PORT',
        'LOG_LEVEL',
        'AIHUB_USER_ACCESS_ISSUER',
        'AIHUB_PRODUCTION_HOST',
        'AIHUB_TRUSTED_PROXY_IP',
        'DOWNSTREAM_AI_WRITING_URL',
        'DOWNSTREAM_AI_SPEAKING_URL',
        'RESEND_FROM',
        'CUSTOMER_WEB_BASE_URL',
        'DOWNSTREAM_AI_WRITING_TOKEN',
      ]),
    );
    expect(error.message).not.toContain('secret-that-must-not-appear');
  });

  it('aggregates unsafe host bindings by variable name', () => {
    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        NODE_ENV: 'production',
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        DATABASE_URL: 'postgres://user:password@db.test.invalid/aihub',
        REDIS_URL: 'redis://user:password@redis.test.invalid/0',
        DOWNSTREAM_AI_WRITING_URL: 'https://writing.test.invalid',
        DOWNSTREAM_AI_SPEAKING_URL: 'https://speaking.test.invalid',
        RESEND_FROM: 'no-reply@test.invalid',
        CUSTOMER_WEB_BASE_URL: 'https://customer.test.invalid',
        AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'true',
        AIHUB_PRODUCTION_HOST: 'api.aihub.example.com',
        AIHUB_STAGING_HOST: 'API.AIHUB.EXAMPLE.COM.',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    expect((caught as RuntimeConfigurationError).variableNames).toEqual(
      expect.arrayContaining([
        'AIHUB_PRODUCTION_HOST',
        'AIHUB_STAGING_HOST',
        'AIHUB_ALLOW_UNAUTHENTICATED_DEV',
      ]),
    );
    expect((caught as Error).message).not.toContain('test.invalid');
  });

  it('requires explicit AIHUB_RUNTIME_DATABASE_SCOPE in deployed modes and rejects absent or blank', () => {
    for (const mode of ['production', 'staging'] as const) {
      let caught: unknown;
      try {
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          AIHUB_RUNTIME_DATABASE_SCOPE: undefined,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RuntimeConfigurationError);
      expect((caught as RuntimeConfigurationError).variableNames).toContain(
        'AIHUB_RUNTIME_DATABASE_SCOPE',
      );

      let blankCaught: unknown;
      try {
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          AIHUB_RUNTIME_DATABASE_SCOPE: '   ',
        });
      } catch (error) {
        blankCaught = error;
      }
      expect(blankCaught).toBeInstanceOf(RuntimeConfigurationError);
      expect(
        (blankCaught as RuntimeConfigurationError).variableNames,
      ).toContain('AIHUB_RUNTIME_DATABASE_SCOPE');
    }
  });

  it('enforces scope-specific hostname requirements in deployed modes', () => {
    // Production scope requires AIHUB_PRODUCTION_HOST
    let productionCaught: unknown;
    try {
      loadRuntimeConfiguration({
        ...deployedEnvironment,
        NODE_ENV: 'production',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
        AIHUB_PRODUCTION_HOST: undefined,
      });
    } catch (error) {
      productionCaught = error;
    }
    expect(productionCaught).toBeInstanceOf(RuntimeConfigurationError);
    expect(
      (productionCaught as RuntimeConfigurationError).variableNames,
    ).toContain('AIHUB_PRODUCTION_HOST');

    // Sandbox scope requires AIHUB_SANDBOX_HOST, not AIHUB_PRODUCTION_HOST
    let sandboxMissingCaught: unknown;
    try {
      loadRuntimeConfiguration({
        ...deployedEnvironment,
        NODE_ENV: 'production',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
        AIHUB_PRODUCTION_HOST: undefined,
        AIHUB_SANDBOX_HOST: undefined,
      });
    } catch (error) {
      sandboxMissingCaught = error;
    }
    expect(sandboxMissingCaught).toBeInstanceOf(RuntimeConfigurationError);
    expect(
      (sandboxMissingCaught as RuntimeConfigurationError).variableNames,
    ).toContain('AIHUB_SANDBOX_HOST');
    expect(
      (sandboxMissingCaught as RuntimeConfigurationError).variableNames,
    ).not.toContain('AIHUB_PRODUCTION_HOST');

    // Sandbox scope succeeds when AIHUB_SANDBOX_HOST is provided
    const sandboxConfig = loadRuntimeConfiguration({
      ...deployedEnvironment,
      NODE_ENV: 'production',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
      AIHUB_PRODUCTION_HOST: undefined,
      AIHUB_SANDBOX_HOST: 'sandbox.test.invalid',
    });
    expect(sandboxConfig.AIHUB_SANDBOX_HOST).toBe('sandbox.test.invalid');
  });

  it('rejects host bindings that collide with hard-coded server hostnames of another environment', () => {
    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        ...deployedEnvironment,
        NODE_ENV: 'production',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
        AIHUB_SANDBOX_HOST: 'api.aihubproduction.com',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    expect((caught as RuntimeConfigurationError).variableNames).toContain(
      'AIHUB_SANDBOX_HOST',
    );

    let productionCaught: unknown;
    try {
      loadRuntimeConfiguration({
        ...deployedEnvironment,
        NODE_ENV: 'production',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
        AIHUB_PRODUCTION_HOST: 'sandbox.aihubproduction.com',
      });
    } catch (error) {
      productionCaught = error;
    }
    expect(productionCaught).toBeInstanceOf(RuntimeConfigurationError);
    expect(
      (productionCaught as RuntimeConfigurationError).variableNames,
    ).toContain('AIHUB_PRODUCTION_HOST');
  });

  it('records the type, default, required mode, and secret status in one schema', () => {
    expect(runtimeEnvironmentMetadata['PORT']).toMatchObject({
      type: 'number',
      defaultValue: 3000,
    });
    expect(
      runtimeEnvironmentMetadata['AIHUB_QUOTA_SCRUBBER_INTERVAL_MS'],
    ).toMatchObject({ type: 'number', defaultValue: 300_000 });
    expect(
      runtimeEnvironmentMetadata['AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_ABS'],
    ).toMatchObject({ type: 'number', defaultValue: 0 });
    expect(
      runtimeEnvironmentMetadata[
        'AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_PERCENT'
      ],
    ).toMatchObject({ type: 'number', defaultValue: 5 });
    expect(
      runtimeEnvironmentMetadata['AIHUB_DATABASE_POOLER_ENABLED'],
    ).toMatchObject({ type: 'boolean', defaultValue: false });
    expect(
      runtimeEnvironmentMetadata['AIHUB_RUNTIME_DATABASE_SCOPE'],
    ).toMatchObject({
      type: 'enum',
      defaultValue: 'production',
      requiredIn: ['staging', 'production'],
    });
    expect(runtimeEnvironmentMetadata['SEAWEEDFS_ACCESS_KEY_ID']?.secret).toBe(
      true,
    );
    expect(
      runtimeEnvironmentMetadata['DOWNSTREAM_AI_WRITING_URL']?.requiredIn,
    ).toEqual(['staging', 'production']);
    expect(
      runtimeEnvironmentMetadata['AIHUB_EMAIL_SEND_RATE_LIMIT'],
    ).toMatchObject({
      type: 'number',
      requiredIn: ['staging', 'production'],
    });
    expect(
      runtimeEnvironmentMetadata['AIHUB_EMAIL_SEND_RATE_DURATION_MS'],
    ).toMatchObject({ type: 'number', requiredIn: ['staging', 'production'] });
    expect(
      runtimeEnvironmentMetadata['AIHUB_EMAIL_SEND_RATE_REDIS_URL'],
    ).toMatchObject({
      type: 'string',
      secret: true,
      requiredIn: ['staging', 'production'],
    });
    expect(
      runtimeEnvironmentMetadata['AIHUB_EMAIL_DAILY_SEND_BUDGET'],
    ).toMatchObject({
      type: 'number',
      requiredIn: ['staging', 'production'],
    });
    expect(
      runtimeEnvironmentMetadata['AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL'],
    ).toMatchObject({
      type: 'string',
      secret: true,
      requiredIn: ['staging', 'production'],
    });
  });

  it('requires the BFF environment secret only for the environment secret source', () => {
    const secret =
      runtimeEnvironmentMetadata['AIHUB_WEB_SESSION_CLIENT_SECRET'];

    expect(secret).toMatchObject({
      type: 'string',
      secret: true,
      requiredIn: ['staging', 'production'],
      requiredWhenSecretSource: true,
    });

    const reportedIn = (mode: string, source = 'env'): readonly string[] => {
      try {
        loadRuntimeConfiguration({
          NODE_ENV: mode,
          AIHUB_RUNTIME_SECRET_SOURCE: source,
        });
        return [];
      } catch (error) {
        return (error as RuntimeConfigurationError).variableNames;
      }
    };

    // Only this variable's own absence is asserted: an instance missing other
    // required settings fails for its own reasons.
    expect(reportedIn('production')).toContain(
      'AIHUB_WEB_SESSION_CLIENT_SECRET',
    );
    expect(reportedIn('staging')).toContain('AIHUB_WEB_SESSION_CLIENT_SECRET');
    for (const mode of ['production', 'staging']) {
      expect(reportedIn(mode, 'agent-file')).not.toContain(
        'AIHUB_WEB_SESSION_CLIENT_SECRET',
      );
    }
    expect(reportedIn('development')).not.toContain(
      'AIHUB_WEB_SESSION_CLIENT_SECRET',
    );
    expect(reportedIn('test')).not.toContain('AIHUB_WEB_SESSION_CLIENT_SECRET');
  });

  it.each(['production', 'staging'] as const)(
    'boots %s configuration without an environment copy of the Vault BFF secret',
    (mode) => {
      const config = loadRuntimeConfiguration({
        NODE_ENV: mode,
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connection-secrets.json',
        AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal-secrets.json',
        DATABASE_URL: 'postgres://fake:fake@db.test.invalid/aihub',
        REDIS_URL: 'redis://redis.test.invalid/0',
        AIHUB_EMAIL_SEND_RATE_REDIS_URL: 'redis://redis.test.invalid/2',
        AIHUB_EMAIL_SEND_RATE_LIMIT: '2',
        AIHUB_EMAIL_SEND_RATE_DURATION_MS: '1000',
        AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL:
          'postgres://budget:fake@db.test.invalid/aihub',
        AIHUB_EMAIL_WAL_DATABASE_URL:
          'postgres://email-wal:fake@db.test.invalid/aihub',
        AIHUB_EMAIL_DAILY_SEND_BUDGET: '80',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
        AIHUB_PRODUCTION_HOST: 'api.test.invalid',
        DOWNSTREAM_AI_WRITING_URL: 'https://writing.test.invalid',
        DOWNSTREAM_AI_SPEAKING_URL: 'https://speaking.test.invalid',
        RESEND_FROM: 'no-reply@test.invalid',
        CUSTOMER_WEB_BASE_URL: 'https://customer.test.invalid',
      });
      expect(config.AIHUB_WEB_SESSION_CLIENT_SECRET).toBeUndefined();
      expect(config.AIHUB_EMAIL_SEND_RATE_LIMIT).toBe(2);
      expect(config.AIHUB_EMAIL_SEND_RATE_DURATION_MS).toBe(1_000);
      expect(config.AIHUB_EMAIL_DAILY_SEND_BUDGET).toBe(80);
    },
  );

  it('requires an explicit account-wide email cap and shared Redis connection in deployed modes', () => {
    for (const mode of ['production', 'staging']) {
      let names: readonly string[] = [];
      try {
        loadRuntimeConfiguration({
          NODE_ENV: mode,
          AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
          AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
          AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
          AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connection-secrets.json',
          AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal-secrets.json',
        });
      } catch (error) {
        names = (error as RuntimeConfigurationError).variableNames;
      }
      expect(names).toEqual(
        expect.arrayContaining([
          'AIHUB_EMAIL_SEND_RATE_LIMIT',
          'AIHUB_EMAIL_SEND_RATE_DURATION_MS',
          'AIHUB_EMAIL_SEND_RATE_REDIS_URL',
          'AIHUB_EMAIL_DAILY_SEND_BUDGET',
          'AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL',
        ]),
      );
    }
  });

  it('keeps secret values out of the Nest application config provider', () => {
    const previousProxyIp = process.env['AIHUB_TRUSTED_PROXY_IP'];
    process.env['AIHUB_TRUSTED_PROXY_IP'] ??= '127.0.0.1';
    const configuration = appConfig();
    if (previousProxyIp === undefined) {
      delete process.env['AIHUB_TRUSTED_PROXY_IP'];
    }

    expect(configuration).not.toHaveProperty('DATABASE_URL');
    expect(configuration).not.toHaveProperty('DOWNSTREAM_AI_WRITING_TOKEN');
    expect(configuration).not.toHaveProperty(
      'AIHUB_USER_ACCESS_JWT_PRIVATE_KEY',
    );
    expect(configuration).not.toHaveProperty('AIHUB_WEB_SESSION_CLIENT_SECRET');
    expect(configuration).not.toHaveProperty('AIHUB_IDENTITY_CACHE_HMAC_KEY');
  });

  it.each(['production', 'staging'] as const)(
    'requires an HTTPS OTLP trace endpoint in %s',
    (mode) => {
      let caught: unknown;
      try {
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:
            'http://otel.test.invalid/v1/traces',
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(RuntimeConfigurationError);
      expect((caught as RuntimeConfigurationError).variableNames).toContain(
        'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      );
      expect((caught as Error).message).not.toContain('otel.test.invalid');
      expect(
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:
            'https://otel.test.invalid/v1/traces',
        }).OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      ).toBe('https://otel.test.invalid/v1/traces');
    },
  );

  it.each(['development', 'test'] as const)(
    'allows a local HTTP OTLP trace endpoint in %s',
    (mode) => {
      expect(
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://127.0.0.1:4318/v1/traces',
        }).OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
      ).toBe('http://127.0.0.1:4318/v1/traces');
    },
  );

  it.each(['production', 'staging'] as const)(
    'requires an HTTPS Legacy Content Backend URL in %s, since requests carry its internal key',
    (mode) => {
      let caught: unknown;
      try {
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          AIHUB_LEGACY_BACKEND_URL: 'http://legacy.test.invalid',
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(RuntimeConfigurationError);
      expect((caught as RuntimeConfigurationError).variableNames).toEqual([
        'AIHUB_LEGACY_BACKEND_URL',
      ]);
    },
  );

  it('allows a local HTTP Legacy Content Backend URL in development', () => {
    expect(
      loadRuntimeConfiguration({
        ...deployedEnvironment,
        NODE_ENV: 'development',
        AIHUB_LEGACY_BACKEND_URL: 'http://127.0.0.1:5000',
      }).AIHUB_LEGACY_BACKEND_URL,
    ).toBe('http://127.0.0.1:5000');
  });
});
