import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repositoryRoot = join(__dirname, '..', '..', '..');
const temporaryRoot = join(repositoryRoot, 'temp');
const provisioner = join(
  repositoryRoot,
  'ops',
  'vault',
  'provision-runtime-secrets.mjs',
);
const mockVaultPreload = join(
  repositoryRoot,
  'test',
  'fixtures',
  'vault',
  'mock-vault-preload.mjs',
);

const wrappingTokenSentinels = [
  'wrap-runtime-sentinel',
  'wrap-pgbouncer-sentinel',
];

interface CapturedVaultCall {
  readonly args: readonly string[];
  readonly argvContainsWrappingToken: boolean;
  readonly operatorTokenRetained: boolean;
  readonly wrappingTokenScopedToChild: boolean;
}

interface ProvisionResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly calls: readonly CapturedVaultCall[];
  readonly runtimeSecretExists: boolean;
  readonly runtimeSecretContents: string | null;
  readonly runtimeSecretMode: number | null;
  readonly poolerSecretExists: boolean;
  readonly poolerSecretContents: string | null;
  readonly poolerSecretMode: number | null;
}

interface ProvisionOptions {
  readonly existingPoolerSecretIdFile?: boolean;
  readonly missingPolicy?: 'runtime' | 'pgbouncer';
  readonly poolerSecretDestinationConfigured?: boolean;
  readonly poolerRuntimePoolMax?: string;
}

function applicationBudget(application: string) {
  return {
    application,
    host: 'db.example.invalid',
    port: 5432,
    database: 'aihub',
    max_db_connections: 4,
    max_db_client_connections: 6,
    client_pool_max: 2,
    max_process_overlap: 3,
    approved_by: 'fixture-owner',
    evidence: 'fixture application cap',
    approved_at: '2026-11-01',
    users: [
      {
        username: `user_${application.replaceAll('-', '_')}`,
        password: `fixture-${application}-password`,
      },
    ],
  };
}

function credentials() {
  const runtimeBundles: Record<string, Record<string, string>> = {
    'ai-speaking.json': { client_id: 'fixture', secret_key: 'fixture' },
    'ai-writing.json': { token: 'fixture' },
    'resend.json': { api_key: 'fixture' },
    'user-access-jwt.json': { private_key_pem: 'fixture', key_id: 'fixture' },
    'seaweedfs.json': {
      access_key_id: 'fixture',
      secret_access_key: 'fixture',
    },
    'database.json': { url: 'fixture', email_wal_url: 'fixture' },
    'database-migration.json': { url: 'fixture' },
    'redis.json': { url: 'fixture' },
    'email-limits.json': {
      email_send_budget_url: 'fixture',
      email_send_rate_url: 'fixture',
    },
    'email-outbox.json': { current_key_id: 'fixture', keys: '{}' },
    'web-session.json': { client_secret: 'fixture' },
    'auth-mfa.json': { current_key_id: 'fixture', keys: '{}' },
    'legacy-content-backend.json': { internal_key: 'fixture' },
  };

  const databases = {
    aihub_be: applicationBudget('aihub-be'),
    aihub_be_read: applicationBudget('aihub-be'),
    ai_writing: applicationBudget('ai-writing'),
    ai_speaking: applicationBudget('ai-speaking'),
    ai_portal: applicationBudget('ai-portal'),
  };
  return {
    ...runtimeBundles,
    'database-pooler.json': {
      max_connections: 100,
      max_connections_evidence: 'fixture cluster snapshot',
      max_connections_measured_at: '2026-11-01',
      reserved_slots: 3,
      reserved_slots_evidence: 'fixture cluster snapshot',
      reserved_slots_measured_at: '2026-11-01',
      operational_headroom: 5,
      headroom_approved_by: 'fixture-owner',
      headroom_evidence: 'fixture approval',
      headroom_approved_at: '2026-11-01',
      cluster_client_inventory_approved_by: 'fixture-owner',
      cluster_client_inventory_evidence: 'fixture complete inventory',
      cluster_client_inventory_approved_at: '2026-11-01',
      capacity_evidence_valid_through: new Date(Date.now() + 86_400_000)
        .toISOString()
        .slice(0, 10),
      max_client_conn: 32,
      admin_password: 'fixture-admin-password',
      stats_password: 'fixture-stats-password',
      direct_clients: [
        {
          name: 'speaking_app',
          pool_max: 2,
          process_overlap: 1,
          approved_by: 'fixture-owner',
          evidence: 'fixture direct-client cap',
          approved_at: '2026-11-01',
        },
      ],
      databases,
    },
  };
}

function runProvision(
  scenario = 'success',
  existingRuntimeSecret = false,
  environment = 'development',
  bundles: Record<string, unknown> = credentials(),
  productionBundles?: Record<string, Record<string, string>>,
  options: ProvisionOptions = {},
): ProvisionResult {
  mkdirSync(temporaryRoot, { recursive: true });
  const workspace = mkdtempSync(join(temporaryRoot, 'vault-provision-'));
  try {
    const credentialsDirectory = join(workspace, 'credentials');
    mkdirSync(credentialsDirectory);
    for (const [fileName, value] of Object.entries(bundles)) {
      writeFileSync(
        join(credentialsDirectory, fileName),
        JSON.stringify(value),
      );
    }

    const runtimeSecretFile = join(workspace, 'runtime-secret-id');
    const poolerSecretFile = join(workspace, 'pooler-secret-id');
    const policyDirectory = join(workspace, 'ops', 'vault', 'policies');
    mkdirSync(policyDirectory, { recursive: true });
    for (const role of ['runtime', 'pgbouncer'] as const) {
      if (options.missingPolicy === role) continue;
      const policyName = `aihub-${environment}-${role}`;
      const policySource = join(
        repositoryRoot,
        'ops',
        'vault',
        'policies',
        `${policyName}.hcl`,
      );
      if (existsSync(policySource)) {
        writeFileSync(
          join(policyDirectory, `${policyName}.hcl`),
          readFileSync(policySource, 'utf8'),
        );
      }
    }
    if (existingRuntimeSecret) {
      writeFileSync(runtimeSecretFile, 'existing-secret-id');
    }
    if (options.existingPoolerSecretIdFile === true) {
      writeFileSync(poolerSecretFile, 'existing-pooler-secret-id');
    }

    const captureFile = join(workspace, 'captured-vault-calls.json');
    const result = spawnSync(
      'node',
      [
        '--import',
        pathToFileURL(mockVaultPreload).href,
        '-e',
        'import(process.argv[1])',
        pathToFileURL(provisioner).href,
      ],
      {
        cwd: workspace,
        encoding: 'utf8',
        env: {
          ...process.env,
          AIHUB_VAULT_PROVISION_ALLOW: 'true',
          AIHUB_VAULT_ENVIRONMENT: environment,
          AIHUB_VAULT_CREDENTIALS_DIR: credentialsDirectory,
          AIHUB_VAULT_AGENT_CIDR: '172.16.2.1/32',
          AIHUB_VAULT_SECRET_ID_FILE: runtimeSecretFile,
          AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE:
            options.poolerSecretDestinationConfigured === false
              ? ''
              : poolerSecretFile,
          AIHUB_POSTGRES_POOL_MAX_RUNTIME: options.poolerRuntimePoolMax ?? '1',
          AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE: '1',
          AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ: '1',
          AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET: '1',
          MOCK_VAULT_CAPTURE_FILE: captureFile,
          MOCK_VAULT_SCENARIO: scenario,
          ...(productionBundles === undefined
            ? {}
            : {
                MOCK_VAULT_PRODUCTION_BUNDLES:
                  JSON.stringify(productionBundles),
              }),
          VAULT_TOKEN: 'operator-token-sentinel',
        },
      },
    );

    const calls = existsSync(captureFile)
      ? (JSON.parse(readFileSync(captureFile, 'utf8')) as CapturedVaultCall[])
      : [];
    const runtimeSecretExists = existsSync(runtimeSecretFile);
    const poolerSecretExists = existsSync(poolerSecretFile);
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls,
      runtimeSecretExists,
      runtimeSecretContents: runtimeSecretExists
        ? readFileSync(runtimeSecretFile, 'utf8')
        : null,
      runtimeSecretMode: runtimeSecretExists
        ? statSync(runtimeSecretFile).mode & 0o777
        : null,
      poolerSecretExists,
      poolerSecretContents: poolerSecretExists
        ? readFileSync(poolerSecretFile, 'utf8')
        : null,
      poolerSecretMode: poolerSecretExists
        ? statSync(poolerSecretFile).mode & 0o777
        : null,
    };
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    try {
      rmdirSync(temporaryRoot);
    } catch {
      // Another test may still be using the shared temp directory.
    }
  }
}

function expectNoSecretSentinels(output: string): void {
  for (const sentinel of [
    ...wrappingTokenSentinels,
    'operator-token-sentinel',
    'runtime-secret-id-sentinel',
    'pgbouncer-secret-id-sentinel',
  ]) {
    expect(output.includes(sentinel)).toBe(false);
  }
}

/** The Sandbox realm's bundles (ADR-0244): its own fields and the signer. */
function sandboxCredentials(): Record<string, unknown> {
  const shared: Record<string, unknown> = { ...credentials() };
  for (const production of [
    'database.json',
    'redis.json',
    'email-limits.json',
    'database-pooler.json',
  ]) {
    delete shared[production];
  }
  return {
    ...shared,
    'database.json': {
      sandbox_url: 'fixture',
      sandbox_control_plane_read_url: 'fixture',
      sandbox_email_wal_url: 'fixture',
    },
    'redis.json': { sandbox_url: 'fixture' },
    'database-migration.json': { sandbox_url: 'fixture' },
    'sandbox-assertion.json': { private_key_pem: 'fixture', key_id: 'fixture' },
  };
}

function kvPutPaths(result: ProvisionResult): string[] {
  return result.calls
    .filter((call) => call.args[0] === 'kv' && call.args[1] === 'put')
    .map((call) => call.args[2] ?? '');
}

function mutatingVaultCalls(result: ProvisionResult): CapturedVaultCall[] {
  return result.calls.filter(
    (call) =>
      call.args[0] === 'policy' ||
      call.args[0] === 'write' ||
      (call.args[0] === 'kv' && call.args[1] === 'put'),
  );
}

it.each([
  ['auth-mfa.json', 'development'],
  ['email-limits.json', 'production'],
] as const)(
  'preflights missing late bundle %s before changing Vault or Secret ID state',
  (fileName, environment) => {
    const bundles: Record<string, unknown> = credentials();
    delete bundles[fileName];

    const result = runProvision(
      'success',
      true,
      environment,
      bundles,
      undefined,
      {
        existingPoolerSecretIdFile: true,
      },
    );

    expect(result.status).toBe(1);
    expect(mutatingVaultCalls(result)).toEqual([]);
    expect(result.runtimeSecretContents).toBe('existing-secret-id');
    expect(result.poolerSecretContents).toBe('existing-pooler-secret-id');
  },
);

it.each([
  [
    'missing Secret ID destination',
    { poolerSecretDestinationConfigured: false },
    'AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE is required',
  ],
  [
    'invalid pool-size setting',
    { poolerRuntimePoolMax: '0' },
    'AIHUB_POSTGRES_POOL_MAX_RUNTIME is required',
  ],
  [
    'missing PgBouncer policy input',
    { missingPolicy: 'pgbouncer' as const },
    'policy file cannot be read: aihub-development-pgbouncer',
  ],
  [
    'missing runtime policy input',
    { missingPolicy: 'runtime' as const },
    'policy file cannot be read: aihub-development-runtime',
  ],
] as const)(
  'preflights %s before changing Vault or Secret ID state',
  (_case, options, message) => {
    const result = runProvision(
      'success',
      true,
      'development',
      credentials(),
      undefined,
      { ...options, existingPoolerSecretIdFile: true },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(mutatingVaultCalls(result)).toEqual([]);
    expect(result.runtimeSecretContents).toBe('existing-secret-id');
    expect(result.poolerSecretContents).toBe('existing-pooler-secret-id');
  },
);

it('preflights an invalid PgBouncer budget before changing Vault state', () => {
  const bundles: Record<string, unknown> = credentials();
  bundles['database-pooler.json'] = { max_connections: 100 };

  const result = runProvision(
    'success',
    true,
    'development',
    bundles,
    undefined,
    {
      existingPoolerSecretIdFile: true,
    },
  );

  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'credential bundle has an invalid schema: database-pooler.json',
  );
  expect(mutatingVaultCalls(result)).toEqual([]);
  expect(result.runtimeSecretContents).toBe('existing-secret-id');
  expect(result.poolerSecretContents).toBe('existing-pooler-secret-id');
});

it('does not provision optional PgBouncer when its bundle is absent', () => {
  const bundles: Record<string, unknown> = credentials();
  delete bundles['database-pooler.json'];

  const result = runProvision('success', false, 'development', bundles);

  expect(result.status).toBe(0);
  expect(result.runtimeSecretExists).toBe(true);
  expect(result.poolerSecretExists).toBe(false);
  expect(kvPutPaths(result)).not.toContain(
    'secret/aihub/development/database-pooler',
  );
});

describe('Vault runtime realm provisioning (ADR-0244)', () => {
  it('writes the Sandbox signer only to the Sandbox realm and leaves shared paths alone', () => {
    const sandbox = runProvision(
      'success',
      false,
      'sandbox',
      sandboxCredentials(),
    );
    const production = runProvision('success', false, 'production');

    expect(sandbox.status).toBe(0);
    expect(kvPutPaths(sandbox)).toContain(
      'secret/aihub/sandbox/sandbox-assertion',
    );
    expect(kvPutPaths(sandbox)).not.toContain(
      'secret/aihub/shared/email-limits',
    );
    expect(kvPutPaths(sandbox)).toContain(
      'secret/aihub/sandbox/database-migration',
    );
    expect(kvPutPaths(sandbox)).not.toContain(
      'secret/aihub/production/database-migration',
    );
    expect(production.status).toBe(0);
    expect(kvPutPaths(production)).toContain(
      'secret/aihub/production/database-migration',
    );
    expect(kvPutPaths(production)).not.toContain(
      'secret/aihub/sandbox/database-migration',
    );
    expect(kvPutPaths(production)).toContain(
      'secret/aihub/shared/email-limits',
    );
    expect(
      kvPutPaths(production).some((path) =>
        path.endsWith('/sandbox-assertion'),
      ),
    ).toBe(false);
  });

  it('refuses a Sandbox migration bundle carrying a Production field (ADR-0246)', () => {
    const bundles = sandboxCredentials();
    bundles['database-migration.json'] = {
      ...(bundles['database-migration.json'] as object),
      url: 'fixture',
    };

    const result = runProvision('success', false, 'sandbox', bundles);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalid schema: database-migration.json');
    expect(kvPutPaths(result)).not.toContain(
      'secret/aihub/sandbox/database-migration',
    );
  });

  it('refuses a Sandbox database bundle carrying a Production field', () => {
    const bundles = sandboxCredentials();
    bundles['database.json'] = {
      ...(bundles['database.json'] as object),
      url: 'fixture',
    };

    const result = runProvision('success', false, 'sandbox', bundles);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalid schema: database.json');
    expect(kvPutPaths(result)).not.toContain('secret/aihub/sandbox/database');
  });

  it.each(['development', 'staging', 'production'] as const)(
    'accepts optional privacy_erasure_token in ai-writing.json for %s',
    (environment) => {
      const bundles: Record<string, unknown> = credentials();
      bundles['ai-writing.json'] = {
        token: 'fixture',
        privacy_erasure_token: 'fixture-erasure',
      };

      const result = runProvision('success', false, environment, bundles);

      expect(result.status).toBe(0);
      expect(kvPutPaths(result)).toContain(
        `secret/aihub/${environment}/ai-writing`,
      );
    },
  );

  it('refuses a Sandbox ai-writing bundle carrying privacy_erasure_token', () => {
    const bundles = sandboxCredentials();
    bundles['ai-writing.json'] = {
      token: 'fixture',
      privacy_erasure_token: 'fixture-erasure',
    };

    const result = runProvision('success', false, 'sandbox', bundles);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalid schema: ai-writing.json');
    expect(kvPutPaths(result)).not.toContain('secret/aihub/sandbox/ai-writing');
  });

  it.each(['development', 'staging', 'production'] as const)(
    'accepts optional privacy_erasure_token in ai-speaking.json for %s',
    (environment) => {
      const bundles: Record<string, unknown> = credentials();
      bundles['ai-speaking.json'] = {
        client_id: 'fixture',
        secret_key: 'fixture',
        privacy_erasure_token: 'fixture-erasure',
      };

      const result = runProvision('success', false, environment, bundles);

      expect(result.status).toBe(0);
      expect(kvPutPaths(result)).toContain(
        `secret/aihub/${environment}/ai-speaking`,
      );
    },
  );

  it('refuses a Sandbox ai-speaking bundle carrying privacy_erasure_token', () => {
    const bundles = sandboxCredentials();
    bundles['ai-speaking.json'] = {
      client_id: 'fixture',
      secret_key: 'fixture',
      privacy_erasure_token: 'fixture-erasure',
    };

    const result = runProvision('success', false, 'sandbox', bundles);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalid schema: ai-speaking.json');
    expect(kvPutPaths(result)).not.toContain(
      'secret/aihub/sandbox/ai-speaking',
    );
  });
});

/** A Production realm whose every value differs from the Sandbox fixtures. */
function productionBundles(): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(credentials()).map(([fileName, bundle]) => [
      fileName.replace(/\.json$/, ''),
      Object.fromEntries(
        Object.keys(bundle).map((field) => [field, `production-${field}`]),
      ),
    ]),
  );
}

function sandboxKvPuts(result: ProvisionResult): string[] {
  return kvPutPaths(result).filter((path) =>
    path.startsWith('secret/aihub/sandbox/'),
  );
}

describe('Sandbox provisioning refuses Production copies (#2374)', () => {
  it('provisions a Sandbox realm whose values all differ from Production', () => {
    const result = runProvision(
      'success',
      false,
      'sandbox',
      sandboxCredentials(),
      productionBundles(),
    );

    expect(result.status).toBe(0);
    expect(sandboxKvPuts(result)).toContain('secret/aihub/sandbox/resend');
  });

  it.each([
    [
      'the same field',
      'resend.json',
      { api_key: 'carried-over-value' },
      'resend',
      { api_key: 'carried-over-value' },
      'resend.api_key',
    ],
    [
      'a differently named tier field',
      'redis.json',
      { sandbox_url: 'carried-over-value' },
      'redis',
      { url: 'carried-over-value' },
      'redis.sandbox_url',
    ],
    [
      'one key inside an encoded key set',
      'email-outbox.json',
      {
        current_key_id: 'k2',
        keys: JSON.stringify({ k1: 'carried-over-value', k2: 'own-key' }),
      },
      'email-outbox',
      {
        current_key_id: 'k1',
        keys: JSON.stringify({ k1: 'carried-over-value' }),
      },
      'email-outbox.keys',
    ],
  ] as const)(
    'refuses a Production value repeated in %s before any write',
    (_case, fileName, sandboxBundle, bundleName, productionBundle, field) => {
      const result = runProvision(
        'success',
        false,
        'sandbox',
        { ...sandboxCredentials(), [fileName]: sandboxBundle },
        { ...productionBundles(), [bundleName]: productionBundle },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `Sandbox bundle repeats a Production value (ADR-0244): ${field}`,
      );
      expect(result.stdout + result.stderr).not.toContain('carried-over-value');
      expect(sandboxKvPuts(result)).toEqual([]);
      expect(mutatingVaultCalls(result)).toEqual([]);
      expect(result.runtimeSecretExists).toBe(false);
      expect(result.poolerSecretExists).toBe(false);
    },
  );

  it('allows the copies ADR-0244 decision 6 still names', () => {
    const production = productionBundles();
    const bundles = sandboxCredentials();
    for (const name of [
      'ai-speaking',
      'ai-writing',
      'legacy-content-backend',
      'web-session',
    ]) {
      bundles[`${name}.json`] = production[name];
    }

    const result = runProvision(
      'success',
      false,
      'sandbox',
      bundles,
      production,
    );

    expect(result.status).toBe(0);
  });

  it('allows a key identifier both tiers share', () => {
    const result = runProvision(
      'success',
      false,
      'sandbox',
      {
        ...sandboxCredentials(),
        'user-access-jwt.json': { private_key_pem: 'own-key', key_id: 'k1' },
      },
      {
        ...productionBundles(),
        'user-access-jwt': { private_key_pem: 'production-key', key_id: 'k1' },
      },
    );

    expect(result.status).toBe(0);
  });

  it('fails closed when a Production bundle cannot be read', () => {
    const { resend: _unreadable, ...production } = productionBundles();

    const result = runProvision(
      'success',
      false,
      'sandbox',
      sandboxCredentials(),
      production,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Vault command failed: Production bundle read (resend)',
    );
    expect(sandboxKvPuts(result)).toEqual([]);
    expect(mutatingVaultCalls(result)).toEqual([]);
    expect(result.runtimeSecretExists).toBe(false);
    expect(result.poolerSecretExists).toBe(false);
  });

  it('never reads Production bundles for a Production run', () => {
    const result = runProvision('success', false, 'production');

    expect(result.status).toBe(0);
    expect(result.calls.some((call) => call.args[1] === 'get')).toBe(false);
  });
});

describe('Vault runtime Secret ID provisioning', () => {
  it('unwraps runtime and PgBouncer Secret IDs through the child environment', () => {
    const result = runProvision();
    const unwrapCalls = result.calls.filter(
      (call) => call.args[0] === 'unwrap',
    );

    expect(result.status).toBe(0);
    expect(unwrapCalls.length).toBe(2);
    for (const call of unwrapCalls) {
      expect(call.args.join(' ') === 'unwrap -format=json').toBe(true);
      expect(call.argvContainsWrappingToken).toBe(false);
      expect(call.wrappingTokenScopedToChild).toBe(true);
    }
    expect(
      result.calls
        .filter((call) => call.args[0] !== 'unwrap')
        .every((call) => call.operatorTokenRetained),
    ).toBe(true);
    expect(result.runtimeSecretContents === 'runtime-secret-id-sentinel').toBe(
      true,
    );
    expect(result.poolerSecretContents === 'pgbouncer-secret-id-sentinel').toBe(
      true,
    );
    expect(
      process.platform === 'win32' || result.runtimeSecretMode === 0o600,
    ).toBe(true);
    expect(
      process.platform === 'win32' || result.poolerSecretMode === 0o600,
    ).toBe(true);
    expectNoSecretSentinels(result.stdout + result.stderr);
  });

  it.each([
    ['failed-unwrap', 'Vault command failed: AppRole Secret ID unwrap'],
    [
      'malformed-wrapped-json',
      'wrapped AppRole Secret ID response did not return JSON',
    ],
    [
      'missing-wrap-token',
      'wrapped AppRole Secret ID response has no wrapping token',
    ],
    [
      'malformed-unwrapped-json',
      'unwrapped AppRole Secret ID response did not return JSON',
    ],
    [
      'missing-secret-id',
      'unwrapped AppRole Secret ID response has no secret_id',
    ],
  ] as const)('fails closed for %s', (scenario, message) => {
    const result = runProvision(scenario);

    expect(result.status).toBe(1);
    expect(result.stderr.includes(message)).toBe(true);
    expect(result.stderr).toContain(
      'prior Vault or Secret ID changes may already be partially applied',
    );
    expect(result.runtimeSecretExists).toBe(false);
    expect(result.poolerSecretExists).toBe(false);
    expectNoSecretSentinels(result.stdout + result.stderr);
  });

  it('preserves an existing Secret ID file when unwrap fails', () => {
    const result = runProvision('failed-unwrap', true);

    expect(result.status).toBe(1);
    expect(result.runtimeSecretContents === 'existing-secret-id').toBe(true);
    expect(result.poolerSecretExists).toBe(false);
    expectNoSecretSentinels(result.stdout + result.stderr);
  });
});
