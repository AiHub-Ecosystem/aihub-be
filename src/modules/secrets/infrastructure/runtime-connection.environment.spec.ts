import {
  RuntimeConnectionConfigurationError,
  loadRuntimeConnectionEnvironment,
} from './runtime-connection.environment';

const productionCacheKey = Buffer.alloc(32, 1).toString('base64url');
const sandboxCacheKey = Buffer.alloc(32, 2).toString('base64url');

/** What the Production Vault agent renders (ADR-0244): Sandbox fields are null. */
function productionRealm(): Record<string, Record<string, unknown>> {
  return {
    database: {
      url: 'postgresql://production',
      sandbox_url: null,
      sandbox_control_plane_read_url: null,
      email_send_budget_url: 'postgresql://shared-email-budget',
      pooler_url: 'postgresql://app@pooler/aihub',
      sandbox_pooler_url: null,
      control_plane_pooler_url: 'postgresql://app@pooler/aihub_control',
      control_plane_read_pooler_url:
        'postgresql://app@pooler/aihub_control_read',
      email_send_budget_pooler_url:
        'postgresql://app@pooler/aihub_email_budget',
    },
    redis: {
      url: 'redis://production/0',
      sandbox_url: null,
      email_send_rate_url: 'redis://shared/2',
      identity_cache_hmac_key: productionCacheKey,
    },
  };
}

function document(): string {
  return JSON.stringify(productionRealm());
}

/** What the Sandbox Vault agent renders (ADR-0244): Production fields are null. */
function sandboxRealm(): Record<string, Record<string, unknown>> {
  return {
    database: {
      url: null,
      sandbox_url: 'postgresql://sandbox',
      sandbox_control_plane_read_url: 'postgresql://sandbox-control-read',
      email_send_budget_url: 'postgresql://shared-email-budget',
      pooler_url: null,
      sandbox_pooler_url: null,
    },
    redis: {
      url: null,
      sandbox_url: 'redis://sandbox/1',
      email_send_rate_url: 'redis://shared/2',
      sandbox_identity_cache_hmac_key: sandboxCacheKey,
    },
    'sandbox-assertion': {
      private_key_pem: 'private-key',
      key_id: 'sandbox-key',
    },
  };
}

function readSandboxRealm(path: string): string {
  if (path === 'email-wal-sandbox.json') {
    return JSON.stringify({
      email_wal_url: null,
      sandbox_email_wal_url: 'postgresql://sandbox-email-wal',
    });
  }
  return JSON.stringify(sandboxRealm());
}

function readRuntimeSecret(path: string): string {
  if (path === 'email-wal.json') {
    return JSON.stringify({
      email_wal_url: 'postgresql://email-wal',
      sandbox_email_wal_url: null,
    });
  }
  return document();
}

describe('loadRuntimeConnectionEnvironment', () => {
  it('loads production connections without sandbox signing material', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY: 'stale-key',
      AIHUB_SANDBOX_ASSERTION_KID: 'stale-id',
      AIHUB_IDENTITY_CACHE_HMAC_KEY: 'stale-cache-key',
    };

    loadRuntimeConnectionEnvironment({
      env,
      readFile: readRuntimeSecret,
    });

    expect(env['DATABASE_URL']).toBe('postgresql://production');
    expect(env['CONTROL_PLANE_READ_DATABASE_URL']).toBe(
      'postgresql://production',
    );
    expect(env['AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL']).toBe(
      'postgresql://shared-email-budget',
    );
    expect(env['AIHUB_EMAIL_WAL_DATABASE_URL']).toBe('postgresql://email-wal');
    expect(env['REDIS_URL']).toBe('redis://production/0');
    expect(env['AIHUB_EMAIL_SEND_RATE_REDIS_URL']).toBe('redis://shared/2');
    expect(env['AIHUB_IDENTITY_CACHE_HMAC_KEY']).toBe(productionCacheKey);
    expect(env['AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY']).toBeUndefined();
    expect(env['AIHUB_SANDBOX_ASSERTION_KID']).toBeUndefined();
  });

  it('selects sandbox connections for the sandbox container', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal-sandbox.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    };

    loadRuntimeConnectionEnvironment({
      env,
      readFile: readSandboxRealm,
    });

    expect(env['DATABASE_URL']).toBe('postgresql://sandbox');
    expect(env['CONTROL_PLANE_READ_DATABASE_URL']).toBe(
      'postgresql://sandbox-control-read',
    );
    expect(env['AIHUB_EMAIL_DAILY_BUDGET_DATABASE_URL']).toBe(
      'postgresql://shared-email-budget',
    );
    expect(env['AIHUB_EMAIL_WAL_DATABASE_URL']).toBe(
      'postgresql://sandbox-email-wal',
    );
    expect(env['REDIS_URL']).toBe('redis://sandbox/1');
    expect(env['AIHUB_EMAIL_SEND_RATE_REDIS_URL']).toBe('redis://shared/2');
    expect(env['AIHUB_IDENTITY_CACHE_HMAC_KEY']).toBe(sandboxCacheKey);
    expect(env['AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY']).toBe('private-key');
    expect(env['AIHUB_SANDBOX_ASSERTION_KID']).toBe('sandbox-key');
  });

  it.each([
    ['database', 'url', 'postgresql://production-secret'],
    ['database', 'pooler_url', 'postgresql://production-pooler-secret'],
    ['redis', 'url', 'redis://production-secret/0'],
    ['redis', 'identity_cache_hmac_key', productionCacheKey],
  ])(
    'refuses a Sandbox bundle carrying the Production %s.%s (ADR-0244)',
    (section, field, value) => {
      const realm = sandboxRealm();
      const target = realm[section];
      if (target === undefined) throw new Error(`no ${section} section`);
      target[field] = value;
      const env: NodeJS.ProcessEnv = {
        AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
      };

      const load = (): void =>
        loadRuntimeConnectionEnvironment({
          env,
          readFile: () => JSON.stringify(realm),
        });

      expect(load).toThrow(
        `the Sandbox realm carries a Production field: ${section}.${field}`,
      );
      expect(load).not.toThrow(value);
    },
  );

  it('refuses a Sandbox email WAL bundle carrying the Production URL', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    };

    expect(() =>
      loadRuntimeConnectionEnvironment({
        env,
        readFile: (path) =>
          path === 'email-wal.json'
            ? readRuntimeSecret(path)
            : JSON.stringify(sandboxRealm()),
      }),
    ).toThrow(
      'the Sandbox realm carries a Production field: email WAL email_wal_url',
    );
  });

  it.each([
    ['database', 'sandbox_url', 'postgresql://sandbox-secret'],
    [
      'database',
      'sandbox_control_plane_read_url',
      'postgresql://sandbox-control-read-secret',
    ],
    ['redis', 'sandbox_url', 'redis://sandbox-secret/1'],
    ['redis', 'sandbox_identity_cache_hmac_key', sandboxCacheKey],
  ])(
    'refuses a Production bundle carrying the Sandbox %s.%s (ADR-0244)',
    (section, field, value) => {
      const realm = productionRealm();
      const target = realm[section];
      if (target === undefined) throw new Error(`no ${section} section`);
      target[field] = value;
      const env: NodeJS.ProcessEnv = {
        AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      };

      const load = (): void =>
        loadRuntimeConnectionEnvironment({
          env,
          readFile: () => JSON.stringify(realm),
        });

      expect(load).toThrow(
        `the Production realm carries a Sandbox field: ${section}.${field}`,
      );
      expect(load).not.toThrow(value);
    },
  );

  it('refuses a Production bundle carrying the sandbox assertion signer', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
    };

    const load = (): void =>
      loadRuntimeConnectionEnvironment({
        env,
        readFile: () =>
          JSON.stringify({
            ...productionRealm(),
            'sandbox-assertion': {
              private_key_pem: 'private-key',
              key_id: 'k',
            },
          }),
      });

    expect(load).toThrow(
      'the Production realm carries a Sandbox field: sandbox-assertion',
    );
    expect(load).not.toThrow('private-key');
  });

  it('refuses a Production email WAL bundle carrying the Sandbox URL', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_EMAIL_WAL_SECRETS_FILE: 'email-wal-sandbox.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
    };

    expect(() =>
      loadRuntimeConnectionEnvironment({
        env,
        readFile: (path) =>
          path === 'email-wal-sandbox.json'
            ? JSON.stringify({
                email_wal_url: 'postgresql://email-wal',
                sandbox_email_wal_url: 'postgresql://sandbox-email-wal',
              })
            : document(),
      }),
    ).toThrow(
      'the Production realm carries a Sandbox field: email WAL sandbox_email_wal_url',
    );
  });

  it('lets a Sandbox operator command run without any Production URL', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
      AIHUB_OPERATION_SUSPENSION_PRODUCTION_DATABASE_URL: 'stale',
    };

    loadRuntimeConnectionEnvironment({
      env,
      target: 'operator',
      readFile: readSandboxRealm,
    });

    expect(env['DATABASE_URL']).toBe('postgresql://sandbox');
    expect(env['AIHUB_OPERATION_SUSPENSION_SANDBOX_DATABASE_URL']).toBe(
      'postgresql://sandbox',
    );
    expect(
      env['AIHUB_OPERATION_SUSPENSION_PRODUCTION_DATABASE_URL'],
    ).toBeUndefined();
  });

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

  it('loads only the owner URL for a migration process (ADR-0246)', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_MIGRATION_SECRETS_FILE: 'migration.json',
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'unreadable-connections.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      REDIS_URL: 'redis://stale',
    };
    const readFile = (path: string): string => {
      if (path !== 'migration.json') throw new Error('must not be read');
      return JSON.stringify({ url: 'postgresql://owner', sandbox_url: null });
    };

    loadRuntimeConnectionEnvironment({ env, target: 'operator', readFile });

    expect(env['DATABASE_URL']).toBe('postgresql://owner');
    expect(env['REDIS_URL']).toBeUndefined();
  });

  it('selects the sandbox owner URL in sandbox scope', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_MIGRATION_SECRETS_FILE: 'migration.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    };

    loadRuntimeConnectionEnvironment({
      env,
      target: 'operator',
      readFile: () =>
        JSON.stringify({
          url: null,
          sandbox_url: 'postgresql://sandbox-owner',
        }),
    });

    expect(env['DATABASE_URL']).toBe('postgresql://sandbox-owner');
  });

  it('fails closed when the migration file cannot be read', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_MIGRATION_SECRETS_FILE: 'migration.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      DATABASE_URL: 'postgresql://runtime-must-not-win',
    };

    expect(() =>
      loadRuntimeConnectionEnvironment({
        env,
        target: 'operator',
        readFile: () => {
          throw new Error('missing');
        },
      }),
    ).toThrow('migration secret file cannot be read');
  });

  it('refuses a migration bundle carrying the other tier URL', () => {
    const env: NodeJS.ProcessEnv = {
      AIHUB_MIGRATION_SECRETS_FILE: 'migration.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
    };

    expect(() =>
      loadRuntimeConnectionEnvironment({
        env,
        target: 'operator',
        readFile: () =>
          JSON.stringify({
            url: 'postgresql://owner',
            sandbox_url: 'postgresql://sandbox-secret',
          }),
      }),
    ).toThrow('migration sandbox_url');
    expect(env['DATABASE_URL']).toBeUndefined();
  });

  it('fails without exposing a secret when a required connection is missing', () => {
    const marker = 'postgresql://private-password';
    const env: NodeJS.ProcessEnv = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: 'connections.json',
    };

    const load = () =>
      loadRuntimeConnectionEnvironment({
        env,
        readFile: () =>
          JSON.stringify({
            database: { url: marker },
            redis: {},
          }),
      });

    expect(load).toThrow(RuntimeConnectionConfigurationError);
    // The marker is a connection URL carrying a password; it must not reach
    // the error text.
    expect(load).not.toThrow(marker);
  });
});
