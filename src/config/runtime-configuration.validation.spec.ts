import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RuntimeConfigurationError,
  loadRuntimeConfiguration,
} from './runtime-configuration';

describe('runtime configuration', () => {
  it.each(['development', 'test'] as const)(
    'keeps development document-version defaults in %s',
    (mode) => {
      const configuration = loadRuntimeConfiguration({
        NODE_ENV: mode,
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
      });
      expect(configuration).toMatchObject({
        AIHUB_TERMS_VERSION: '2026-01-01-dev',
        AIHUB_PRIVACY_POLICY_VERSION: '2026-01-01-dev',
      });
    },
  );

  it.each(['staging', 'production'] as const)(
    'requires valid legal document versions in %s',
    (mode) => {
      const base = {
        NODE_ENV: mode,
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
      };
      for (const variable of [
        'AIHUB_TERMS_VERSION',
        'AIHUB_PRIVACY_POLICY_VERSION',
      ] as const) {
        for (const value of [undefined, 'bad version!']) {
          let caught: unknown;
          try {
            loadRuntimeConfiguration({
              ...base,
              AIHUB_TERMS_VERSION:
                variable === 'AIHUB_TERMS_VERSION' ? value : 'terms-1',
              AIHUB_PRIVACY_POLICY_VERSION:
                variable === 'AIHUB_PRIVACY_POLICY_VERSION'
                  ? value
                  : 'privacy-1',
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(RuntimeConfigurationError);
          expect((caught as RuntimeConfigurationError).variableNames).toContain(
            variable,
          );
        }
      }
    },
  );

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

  it('no longer accepts a deployment-configured self-serve monthly request quota', () => {
    const base = {
      NODE_ENV: 'test',
      AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
      AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
      AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
      AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
      AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
    } as const;

    // The quota is fixed at 0 for every new Self-serve Organization (#370,
    // ADR-0271), so the variable is no longer part of the runtime schema.
    expect(
      loadRuntimeConfiguration({
        ...base,
        AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA: '100',
      }),
    ).not.toHaveProperty('AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA');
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
        'DOWNSTREAM_AI_SPEAKING_CLIENT_ID',
      ]),
    );
    // ADR-0289: AIHUB no longer sends the legacy Writing token.
    expect(error.variableNames).not.toContain('DOWNSTREAM_AI_WRITING_TOKEN');
    expect(error.message).not.toContain('secret-that-must-not-appear');
  });

  it('keeps the recovery ramp off unless both its Redis URL and phases are set', () => {
    const base = {
      NODE_ENV: 'test',
      AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
      AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
      AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
      AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
      AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
    } as const;
    const phases = JSON.stringify({
      'ai-writing': [{ ratePerSecond: 1, burst: 1, minObservationMs: 1_000 }],
    });

    const unset = loadRuntimeConfiguration(base);
    expect(unset.AIHUB_BREAKER_RECOVERY_REDIS_URL).toBeUndefined();
    expect(unset.AIHUB_BREAKER_RECOVERY_PHASES).toBeUndefined();

    const configured = loadRuntimeConfiguration({
      ...base,
      AIHUB_BREAKER_RECOVERY_REDIS_URL: 'redis://recovery.test.invalid/1',
      AIHUB_BREAKER_RECOVERY_PHASES: phases,
    });
    expect(configured.AIHUB_BREAKER_RECOVERY_REDIS_URL).toBe(
      'redis://recovery.test.invalid/1',
    );
    expect(configured.AIHUB_BREAKER_RECOVERY_PHASES).toBe(phases);
    expect(configured.aiServiceRecoveryPhases).toEqual({
      'ai-writing': [{ ratePerSecond: 1, burst: 1, minObservationMs: 1_000 }],
    });

    const urlOnly = loadRuntimeConfiguration({
      ...base,
      AIHUB_BREAKER_RECOVERY_REDIS_URL: 'redis://recovery.test.invalid/1',
    });
    expect(urlOnly.aiServiceRecoveryPhases).toBeUndefined();
  });

  it.each([
    [
      'phases without a Redis URL',
      {
        AIHUB_BREAKER_RECOVERY_PHASES:
          '{"ai-writing":[{"ratePerSecond":1,"burst":1,"minObservationMs":1000}]}',
      },
      'AIHUB_BREAKER_RECOVERY_REDIS_URL',
    ],
    [
      'phases beside a blank Redis URL',
      {
        AIHUB_BREAKER_RECOVERY_REDIS_URL: '   ',
        AIHUB_BREAKER_RECOVERY_PHASES:
          '{"ai-writing":[{"ratePerSecond":1,"burst":1,"minObservationMs":1000}]}',
      },
      'AIHUB_BREAKER_RECOVERY_REDIS_URL',
    ],
    [
      'invalid phases beside a Redis URL',
      {
        AIHUB_BREAKER_RECOVERY_REDIS_URL: 'redis://recovery.test.invalid/1',
        AIHUB_BREAKER_RECOVERY_PHASES: '{"ai-writing":[]}',
      },
      'AIHUB_BREAKER_RECOVERY_PHASES',
    ],
  ])('refuses %s at startup', (_name, extra, variableName) => {
    let caught: unknown;
    try {
      loadRuntimeConfiguration({
        NODE_ENV: 'test',
        AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
        AIHUB_RUNTIME_SECRETS_FILE: 'runtime-secrets.json',
        AIHUB_AUTH_MFA_SECRETS_FILE: 'auth-mfa-secrets.json',
        AIHUB_USER_ACCESS_ISSUER: 'https://api.test.invalid',
        AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
        ...extra,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RuntimeConfigurationError);
    expect((caught as RuntimeConfigurationError).variableNames).toContain(
      variableName,
    );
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
});
