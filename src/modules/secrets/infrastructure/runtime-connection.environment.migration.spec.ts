import {
  RuntimeConnectionConfigurationError,
  loadRuntimeConnectionEnvironment,
} from './runtime-connection.environment';

describe('loadRuntimeConnectionEnvironment', () => {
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
