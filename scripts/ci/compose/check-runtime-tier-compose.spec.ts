const { validateRuntimeTierCompose } =
  require('./check-runtime-tier-compose.cjs') as {
    validateRuntimeTierCompose: (compose: unknown) => string[];
  };

const CONNECTION_FILE = '/run/secrets/aihub/connection-secrets.json';
const REALM_DIR = {
  production: '/srv/aihub/secrets/runtime',
  sandbox: '/srv/aihub/secrets/runtime-sandbox',
} as const;
const MIGRATION_DIR = {
  production: '/srv/aihub/secrets/migration',
  sandbox: '/srv/aihub/secrets/migration-sandbox',
} as const;

function realmMount(source: string): { source: string; target: string } {
  return { source, target: '/run/secrets/aihub' };
}

function service(
  scope?: string,
  realm: string = scope === 'sandbox'
    ? REALM_DIR.sandbox
    : REALM_DIR.production,
): Record<string, unknown> {
  return {
    environment: {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: CONNECTION_FILE,
      ...(scope === undefined ? {} : { AIHUB_RUNTIME_DATABASE_SCOPE: scope }),
    },
    volumes: [realmMount(realm)],
  };
}

function serviceWithBuckets(
  scope: string,
  bucket: string,
  stagingBucket: string,
): Record<string, unknown> {
  const base = service(scope);
  return {
    ...base,
    environment: {
      ...(base['environment'] as Record<string, unknown>),
      SEAWEEDFS_USER_ASSET_BUCKET: bucket,
      SEAWEEDFS_USER_ASSET_STAGING_BUCKET: stagingBucket,
    },
  };
}

function migrationService(
  scope: string,
  dir: string = MIGRATION_DIR[scope as 'production' | 'sandbox'] ??
    MIGRATION_DIR.production,
  extraVolumes: unknown[] = [],
): Record<string, unknown> {
  return {
    environment: {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: CONNECTION_FILE,
      AIHUB_MIGRATION_SECRETS_FILE:
        '/run/secrets/aihub-migration/database-migration.json',
      AIHUB_RUNTIME_DATABASE_SCOPE: scope,
    },
    volumes: [
      { source: dir, target: '/run/secrets/aihub-migration' },
      ...extraVolumes,
    ],
  };
}

function aihubPostgres(
  capAdd: string[] = ['CHOWN', 'DAC_READ_SEARCH', 'FOWNER', 'SETGID', 'SETUID'],
): Record<string, unknown> {
  return { cap_drop: ['ALL'], cap_add: capAdd };
}

function agent(environment: 'production' | 'sandbox'): Record<string, unknown> {
  return {
    environment: { AIHUB_VAULT_ENVIRONMENT: environment },
    volumes: [
      realmMount(REALM_DIR[environment]),
      {
        source: MIGRATION_DIR[environment],
        target: '/run/secrets/aihub-migration',
      },
    ],
  };
}

function config(): Record<string, unknown> {
  return {
    'x-app-environment': {
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: CONNECTION_FILE,
    },
    services: {
      app: serviceWithBuckets(
        'production',
        'production-user-assets',
        'production-staging',
      ),
      'app-slot-b': service('production'),
      'app-sandbox': serviceWithBuckets(
        'sandbox',
        'sandbox-user-assets',
        'sandbox-staging',
      ),
      'app-sandbox-slot-b': serviceWithBuckets(
        'sandbox',
        'sandbox-user-assets-slot-b',
        'sandbox-staging-slot-b',
      ),
      migrate: migrationService('production'),
      'migrate-sandbox': migrationService('sandbox'),
      'aihub-postgres': aihubPostgres(),
      'vault-agent': agent('production'),
      'vault-agent-sandbox': agent('sandbox'),
      'ops-evidence-sandbox': serviceWithBuckets(
        'sandbox',
        'sandbox-evidence-assets',
        'sandbox-evidence-staging',
      ),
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
      'ops-evidence-sandbox',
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

  it.each([
    ['app-sandbox', REALM_DIR.production],
    ['migrate-sandbox', REALM_DIR.production],
    ['app-slot-b', REALM_DIR.sandbox],
    ['migrate', REALM_DIR.sandbox],
  ])(
    'rejects %s mounting %s, the other tier realm (ADR-0244)',
    (name, realm) => {
      const compose = config();
      const services = compose['services'] as Record<
        string,
        Record<string, unknown>
      >;
      const declared = name.includes('sandbox') ? 'sandbox' : 'production';
      services[name] = service(declared, realm);

      expect(() => validateRuntimeTierCompose(compose)).toThrow(
        `${name} mounts ${realm}, not the ${declared} realm rendered by its Vault agent`,
      );
    },
  );

  it('rejects a migration service that also mounts the runtime realm (ADR-0246)', () => {
    const compose = config();
    (compose['services'] as Record<string, unknown>)['migrate'] =
      migrationService('production', MIGRATION_DIR.production, [
        realmMount(REALM_DIR.production),
      ]);

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      'migrate mounts the runtime realm, but a migration service mounts only its migration secrets (ADR-0246)',
    );
  });

  it('rejects a migration service mounting the other tier migration secrets', () => {
    const compose = config();
    (compose['services'] as Record<string, unknown>)['migrate-sandbox'] =
      migrationService('sandbox', MIGRATION_DIR.production);

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      `migrate-sandbox mounts ${MIGRATION_DIR.production}, not the sandbox migration secrets rendered by its Vault agent`,
    );
  });

  it('rejects a runtime service whose tier has no Vault agent', () => {
    const compose = config();
    delete (compose['services'] as Record<string, unknown>)[
      'vault-agent-sandbox'
    ];

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      'no Vault agent renders the sandbox realm',
    );
  });

  it.each([
    'SEAWEEDFS_USER_ASSET_BUCKET',
    'SEAWEEDFS_USER_ASSET_STAGING_BUCKET',
  ])('rejects Sandbox services that inherit Production %s', (key) => {
    const compose = config();
    const services = compose['services'] as Record<
      string,
      Record<string, unknown>
    >;
    const environment = services['ops-evidence-sandbox']?.[
      'environment'
    ] as Record<string, unknown>;
    const productionEnvironment = services['app']?.['environment'];
    if (
      typeof productionEnvironment !== 'object' ||
      productionEnvironment === null ||
      Array.isArray(productionEnvironment)
    ) {
      throw new Error('production service environment is unavailable');
    }
    environment[key] = (productionEnvironment as Record<string, unknown>)[key];

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      `ops-evidence-sandbox must use its Sandbox ${key}, distinct from Production`,
    );
  });

  it('rejects aihub-postgres without DAC_READ_SEARCH (#298)', () => {
    const compose = config();
    (compose['services'] as Record<string, unknown>)['aihub-postgres'] =
      aihubPostgres(['CHOWN', 'FOWNER', 'SETGID', 'SETUID']);

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      'aihub-postgres must drop ALL and add exactly CHOWN, DAC_READ_SEARCH, FOWNER, SETGID, SETUID (#298)',
    );
  });

  it('rejects a config with no runtime services, so an empty render cannot pass', () => {
    expect(() =>
      validateRuntimeTierCompose({
        services: { 'vault-agent': agent('production') },
      }),
    ).toThrow('no service loads runtime connections');
  });

  it.each([
    [
      'app-sandbox',
      'AIHUB_WRITING_PRIVACY_ERASURE_URL',
      'https://writing.example.invalid',
    ],
    ['app-sandbox', 'AIHUB_WRITING_PRIVACY_ERASURE_URL', ''],
    [
      'app-sandbox-slot-b',
      'AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE',
      '/run/secrets/aihub/writing-privacy-erasure-token',
    ],
    ['ops-evidence-sandbox', 'AIHUB_WRITING_PRIVACY_ERASURE_URL', ''],
    ['migrate-sandbox', 'AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE', ''],
    [
      'app-sandbox',
      'AIHUB_SPEAKING_PRIVACY_ERASURE_URL',
      'https://speaking.example.invalid',
    ],
    ['app-sandbox', 'AIHUB_SPEAKING_PRIVACY_ERASURE_URL', ''],
    [
      'app-sandbox-slot-b',
      'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE',
      '/run/secrets/aihub/speaking-privacy-erasure-token',
    ],
    ['ops-evidence-sandbox', 'AIHUB_SPEAKING_PRIVACY_ERASURE_URL', ''],
    ['migrate-sandbox', 'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE', ''],
  ])('rejects Sandbox service %s setting %s (ADR-0244)', (name, key, value) => {
    const compose = config();
    const services = compose['services'] as Record<
      string,
      Record<string, unknown>
    >;
    const environment = services[name]?.['environment'] as Record<
      string,
      unknown
    >;
    environment[key] = value;

    expect(() => validateRuntimeTierCompose(compose)).toThrow(
      `${name} must not set ${key} (ADR-0244)`,
    );
  });

  it.each([
    [
      'AIHUB_WRITING_PRIVACY_ERASURE_URL',
      'https://writing.example.invalid',
      '',
    ],
    ['AIHUB_WRITING_PRIVACY_ERASURE_URL', '', undefined],
    [
      'AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE',
      '/run/secrets/aihub/writing-privacy-erasure-token',
      undefined,
    ],
    [
      'AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE',
      undefined,
      '/run/secrets/aihub/writing-privacy-erasure-token',
    ],
    [
      'AIHUB_SPEAKING_PRIVACY_ERASURE_URL',
      'https://speaking.example.invalid',
      '',
    ],
    ['AIHUB_SPEAKING_PRIVACY_ERASURE_URL', '', undefined],
    [
      'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE',
      '/run/secrets/aihub/speaking-privacy-erasure-token',
      undefined,
    ],
    [
      'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE',
      undefined,
      '/run/secrets/aihub/speaking-privacy-erasure-token',
    ],
  ])(
    'rejects Production slots that differ on %s',
    (key, appValue, slotBValue) => {
      const compose = config();
      const services = compose['services'] as Record<
        string,
        Record<string, unknown>
      >;
      const appEnv = services['app']?.['environment'] as Record<
        string,
        unknown
      >;
      const slotBEnv = services['app-slot-b']?.['environment'] as Record<
        string,
        unknown
      >;
      if (appValue === undefined) delete appEnv[key];
      else appEnv[key] = appValue;
      if (slotBValue === undefined) delete slotBEnv[key];
      else slotBEnv[key] = slotBValue;

      expect(() => validateRuntimeTierCompose(compose)).toThrow(
        `app and app-slot-b must agree on ${key}`,
      );
    },
  );

  it('accepts Production slots that agree on Writing and Speaking erasure settings', () => {
    const compose = config();
    const services = compose['services'] as Record<
      string,
      Record<string, unknown>
    >;
    for (const name of ['app', 'app-slot-b']) {
      const environment = services[name]?.['environment'] as Record<
        string,
        unknown
      >;
      environment['AIHUB_WRITING_PRIVACY_ERASURE_URL'] =
        'https://writing.example.invalid';
      environment['AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE'] =
        '/run/secrets/aihub/writing-privacy-erasure-token';
      environment['AIHUB_SPEAKING_PRIVACY_ERASURE_URL'] =
        'https://speaking.example.invalid';
      environment['AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE'] =
        '/run/secrets/aihub/speaking-privacy-erasure-token';
    }

    expect(validateRuntimeTierCompose(compose)).toEqual(
      expect.arrayContaining(['app', 'app-slot-b']),
    );
  });
});
