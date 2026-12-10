import { loadRuntimeConnectionEnvironment } from './runtime-connection.environment';

import {
  document,
  productionCacheKey,
  productionRealm,
  readRuntimeSecret,
  readSandboxRealm,
  sandboxCacheKey,
  sandboxRealm,
} from '../../../../test/support/secrets/runtime-connection.environment.spec-support';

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
});
