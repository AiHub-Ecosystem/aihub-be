const { validateRuntimeTierCompose } =
  require('./check-runtime-tier-compose.cjs') as {
    validateRuntimeTierCompose: (compose: unknown) => string[];
  };

const CONNECTION_FILE = '/run/secrets/aihub/connection-secrets.json';

function service(scope?: string): { environment: Record<string, string> } {
  return {
    environment: {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: CONNECTION_FILE,
      ...(scope === undefined ? {} : { AIHUB_RUNTIME_DATABASE_SCOPE: scope }),
    },
  };
}

function config(): Record<string, unknown> {
  return {
    'x-app-environment': {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: CONNECTION_FILE,
    },
    services: {
      app: service('production'),
      'app-slot-b': service('production'),
      'app-sandbox': service('sandbox'),
      'app-sandbox-slot-b': service('sandbox'),
      migrate: service('production'),
      'migrate-sandbox': service('sandbox'),
      'vault-agent': { environment: { AIHUB_VAULT_ENVIRONMENT: 'production' } },
    },
  };
}

describe('production Compose Runtime tier declarations', () => {
  it('accepts every runtime service declaring the tier its name names', () => {
    expect(validateRuntimeTierCompose(config()).sort()).toEqual([
      'app',
      'app-sandbox',
      'app-sandbox-slot-b',
      'app-slot-b',
      'migrate',
      'migrate-sandbox',
    ]);
  });

  it('rejects a shared extension block that hands the tier to every service', () => {
    const compose = config();
    compose['x-app-environment'] = {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: CONNECTION_FILE,
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
    };

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      'x-app-environment must not declare AIHUB_RUNTIME_DATABASE_SCOPE; each service declares its own Runtime tier',
    );
  });

  it('finds the tier in a nested extension block too', () => {
    const compose = config();
    compose['x-app-service'] = {
      environment: { AIHUB_RUNTIME_DATABASE_SCOPE: 'production' },
    };

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      'x-app-service must not declare AIHUB_RUNTIME_DATABASE_SCOPE',
    );
  });

  it('rejects a runtime service that declares no tier', () => {
    const compose = config();
    (compose['services'] as Record<string, unknown>)['app'] = service();

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      'app loads runtime connections but declares no AIHUB_RUNTIME_DATABASE_SCOPE',
    );
  });

  it.each([
    ['app-sandbox-slot-b', 'production', 'sandbox'],
    ['app-slot-b', 'sandbox', 'production'],
    ['migrate-sandbox', 'production', 'sandbox'],
  ])('rejects %s declaring %s', (name, declared, expected) => {
    const compose = config();
    (compose['services'] as Record<string, unknown>)[name] = service(declared);

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      `${name} declares Runtime tier "${declared}", expected ${expected}`,
    );
  });

  it('rejects a config with no runtime services, so an empty render cannot pass', () => {
    expect(() =>
      validateRuntimeTierCompose({ services: { 'vault-agent': {} } }),
    ).toThrow('no service loads runtime connections');
  });
});
