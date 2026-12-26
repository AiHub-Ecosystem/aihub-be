import {
  RuntimeConnectionConfigurationError,
  loadRuntimeConnectionEnvironment,
} from './runtime-connection.environment';

import {
  document,
  readRuntimeSecret,
} from '../../../../test/support/secrets/runtime-connection.environment.spec-support';

describe('loadRuntimeConnectionEnvironment', () => {
  it('fails startup in deployed modes when database scope is missing or blank', () => {
    for (const mode of ['production', 'staging']) {
      const env: NodeJS.ProcessEnv = {
        NODE_ENV: mode,
        AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      };
      expect(() =>
        loadRuntimeConnectionEnvironment({
          env,
          readFile: readRuntimeSecret,
        }),
      ).toThrow(RuntimeConnectionConfigurationError);

      const blankEnv: NodeJS.ProcessEnv = {
        NODE_ENV: mode,
        AIHUB_RUNTIME_DATABASE_SCOPE: '   ',
        AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      };
      expect(() =>
        loadRuntimeConnectionEnvironment({
          env: blankEnv,
          readFile: readRuntimeSecret,
        }),
      ).toThrow(RuntimeConnectionConfigurationError);
    }
  });

  it('uses Vault-provided PgBouncer URLs for runtime and direct URLs for operators', () => {
    const runtimeEnv: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal.json',
      AIHUB_DATABASE_POOLER_ENABLED: 'true',
    };
    loadRuntimeConnectionEnvironment({
      env: runtimeEnv,
      readFile: readRuntimeSecret,
    });

    expect(runtimeEnv).toMatchObject({
      DATABASE_URL: 'postgresql://app@pooler/aihub',
      CONTROL_PLANE_DATABASE_URL: 'postgresql://app@pooler/aihub_control',
      CONTROL_PLANE_READ_DATABASE_URL:
        'postgresql://app@pooler/aihub_control_read',
      AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL:
        'postgresql://app@pooler/aihub_email_budget',
      AIHUB_EMAIL_WAL_DATABASE_URL: 'postgresql://email-wal',
    });

    const operatorEnv: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal.json',
      AIHUB_DATABASE_POOLER_ENABLED: 'true',
    };
    loadRuntimeConnectionEnvironment({
      env: operatorEnv,
      target: 'operator',
      readFile: readRuntimeSecret,
    });

    expect(operatorEnv['DATABASE_URL']).toBe('postgresql://production');
    expect(operatorEnv['CONTROL_PLANE_DATABASE_URL']).toBe(
      'postgresql://production',
    );
    expect(operatorEnv['CONTROL_PLANE_READ_DATABASE_URL']).toBe(
      'postgresql://production',
    );
    expect(operatorEnv['AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL']).toBe(
      'postgresql://shared-email-budget',
    );
    expect(operatorEnv['AIHUB_EMAIL_WAL_DATABASE_URL']).toBe(
      'postgresql://email-wal',
    );
    expect(
      operatorEnv['AIHUB_OPERATION_SUSPENSION_PRODUCTION_DATABASE_URL'],
    ).toBe('postgresql://production');
    // Suspending Sandbox needs a Sandbox-tier operator (ADR-0244).
    expect(
      operatorEnv['AIHUB_OPERATION_SUSPENSION_SANDBOX_DATABASE_URL'],
    ).toBeUndefined();
    expect(runtimeEnv['AIHUB_OPERATION_SUSPENSION_SANDBOX_DATABASE_URL']).toBe(
      undefined,
    );
  });

  it('fails closed when PgBouncer is enabled but a role URL is missing', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal.json',
      AIHUB_DATABASE_POOLER_ENABLED: 'true',
    };
    const missingPoolerUrls = JSON.stringify({
      database: {
        url: 'postgresql://production',
        email_send_budget_url: 'postgresql://shared-email-budget',
      },
      redis: {
        url: 'redis://production/0',
        email_send_rate_url: 'redis://shared/2',
      },
    });

    expect(() =>
      loadRuntimeConnectionEnvironment({
        env,
        readFile: (path) =>
          path === 'email-wal.json'
            ? JSON.stringify({
                email_wal_url: 'postgresql://email-wal',
              })
            : missingPoolerUrls,
      }),
    ).toThrow('PgBouncer runtime URL');
  });

  it('leaves an explicit local environment untouched without a connection file', () => {
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgresql://local',
      REDIS_URL: 'redis://local/0',
    };

    loadRuntimeConnectionEnvironment({ env });

    expect(env).toMatchObject({
      DATABASE_URL: 'postgresql://local',
      REDIS_URL: 'redis://local/0',
    });
  });

  it('clears an environment key when the Vault bundle omits the optional key', () => {
    const redis = JSON.parse(document()) as {
      redis: Record<string, string>;
    };
    delete redis.redis['identity_cache_hmac_key'];
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_IDENTITY_CACHE_HMAC_KEY: 'stale-cache-key',
    };

    loadRuntimeConnectionEnvironment({
      env,
      readFile: () => JSON.stringify(redis),
    });

    expect(env['AIHUB_IDENTITY_CACHE_HMAC_KEY']).toBeUndefined();
  });

  it('applies the optional breaker recovery Redis URL and clears it when absent', () => {
    const present = JSON.parse(document()) as {
      redis: Record<string, string>;
    };
    present.redis['breaker_recovery_url'] = 'redis://shared/3';
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
    };
    loadRuntimeConnectionEnvironment({
      env,
      readFile: () => JSON.stringify(present),
    });
    expect(env['AIHUB_BREAKER_RECOVERY_REDIS_URL']).toBe('redis://shared/3');

    const absent = JSON.parse(document()) as {
      redis: Record<string, string>;
    };
    delete absent.redis['breaker_recovery_url'];
    const staleEnv: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_BREAKER_RECOVERY_REDIS_URL: 'redis://stale/3',
    };
    loadRuntimeConnectionEnvironment({
      env: staleEnv,
      readFile: () => JSON.stringify(absent),
    });
    expect(staleEnv['AIHUB_BREAKER_RECOVERY_REDIS_URL']).toBeUndefined();
  });
});
