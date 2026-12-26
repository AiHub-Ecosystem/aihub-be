import { deployedEnvironment } from '../../test/support/config/runtime-configuration.spec-support';
import {
  RuntimeConfigurationError,
  appConfig,
  loadRuntimeConfiguration,
} from './runtime-configuration';

describe('runtime configuration', () => {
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
        AIHUB_TERMS_VERSION: '2026-01-01-dev',
        AIHUB_PRIVACY_POLICY_VERSION: '2026-01-01-dev',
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

  it.each(['production', 'staging'] as const)(
    'requires an HTTPS Sentry DSN in %s (#465)',
    (mode) => {
      let caught: unknown;
      try {
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          SENTRY_DSN: 'http://sentry.test.invalid/0',
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(RuntimeConfigurationError);
      expect((caught as RuntimeConfigurationError).variableNames).toContain(
        'SENTRY_DSN',
      );
      expect((caught as Error).message).not.toContain('sentry.test.invalid');
      expect(
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          SENTRY_DSN: 'https://public@sentry.test.invalid/0',
        }).SENTRY_DSN,
      ).toBe('https://public@sentry.test.invalid/0');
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

  it.each(['development', 'test'] as const)(
    'allows a local HTTP Sentry DSN in %s',
    (mode) => {
      expect(
        loadRuntimeConfiguration({
          ...deployedEnvironment,
          NODE_ENV: mode,
          SENTRY_DSN: 'http://127.0.0.1:9000/0',
        }).SENTRY_DSN,
      ).toBe('http://127.0.0.1:9000/0');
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
