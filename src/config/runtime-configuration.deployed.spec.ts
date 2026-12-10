import { deployedEnvironment } from '../../test/support/config/runtime-configuration.spec-support';
import {
  RuntimeConfigurationError,
  loadRuntimeConfiguration,
  runtimeEnvironmentMetadata,
} from './runtime-configuration';

describe('runtime configuration', () => {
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
});
