const { readFileSync } = require('node:fs');

const SCOPE = 'AIHUB_RUNTIME_DATABASE_SCOPE';
const CONNECTION_FILE = 'AIHUB_RUNTIME_CONNECTION_SECRETS_FILE';
const MIGRATION_FILE = 'AIHUB_MIGRATION_SECRETS_FILE';
const MIGRATION_TARGET = '/run/secrets/aihub-migration';
const ERASURE_PROVIDER_VARS = [
  'AIHUB_WRITING_PRIVACY_ERASURE_URL',
  'AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE',
  'AIHUB_SPEAKING_PRIVACY_ERASURE_URL',
  'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE',
];

/** @param {string} name @param {Record<string, unknown>} environment */
function assertNoProviderErasure(name, environment) {
  for (const key of ERASURE_PROVIDER_VARS) {
    if (environment[key] !== undefined) {
      throw new Error(`${name} must not set ${key} (ADR-0244)`);
    }
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {boolean} */
function declaresScope(value) {
  if (Array.isArray(value)) return value.some(declaresScope);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, nested]) => key === SCOPE || declaresScope(nested),
  );
}

/**
 * The host directory a service mounts at /run/secrets/aihub, the rendered realm.
 *
 * @param {unknown} service
 * @returns {string | undefined}
 */
function realmMountSource(service, target = '/run/secrets/aihub') {
  const volumes =
    isRecord(service) && Array.isArray(service.volumes) ? service.volumes : [];
  for (const volume of volumes) {
    if (
      isRecord(volume) &&
      volume.target === target &&
      typeof volume.source === 'string'
    ) {
      return volume.source;
    }
  }
  return undefined;
}

/**
 * A Runtime tier is declared by the service that runs it, never inherited from
 * a shared block (ADR-0243): an inherited default is how a new service would
 * start against Production without anyone writing "production".
 *
 * @param {unknown} compose resolved `docker compose config --format json`
 * @returns {string[]} the runtime services checked
 */
function validateRuntimeTierCompose(compose) {
  const root = isRecord(compose) ? compose : {};
  for (const [key, value] of Object.entries(root)) {
    if (key.startsWith('x-') && declaresScope(value)) {
      throw new Error(
        `${key} must not declare ${SCOPE}; each service declares its own Runtime tier`,
      );
    }
  }

  const services = isRecord(root.services) ? root.services : {};
  /** @type {Map<string, string>} */
  const realmDirs = new Map();
  /** @type {Map<string, string>} */
  const migrationDirs = new Map();
  for (const service of Object.values(services)) {
    const environment =
      isRecord(service) && isRecord(service.environment)
        ? service.environment
        : {};
    const realm = environment.AIHUB_VAULT_ENVIRONMENT;
    const dir = realmMountSource(service);
    if (typeof realm === 'string' && dir !== undefined) {
      realmDirs.set(realm, dir);
    }
    const migrationDir = realmMountSource(service, MIGRATION_TARGET);
    if (typeof realm === 'string' && migrationDir !== undefined) {
      migrationDirs.set(realm, migrationDir);
    }
  }
  /** @type {string[]} */
  const checked = [];
  for (const [name, service] of Object.entries(services)) {
    const environment =
      isRecord(service) && isRecord(service.environment)
        ? service.environment
        : {};
    // Migration services mount only the owner bundle (ADR-0246), never the
    // runtime realm named by the shared connection-file variable.
    if (environment[MIGRATION_FILE] !== undefined) {
      const migrationDeclared = environment[SCOPE];
      const migrationExpected = name.includes('sandbox')
        ? 'sandbox'
        : 'production';
      if (migrationDeclared !== migrationExpected) {
        throw new Error(
          `${name} declares Runtime tier ${JSON.stringify(migrationDeclared)}, expected ${migrationExpected}`,
        );
      }
      const migrationDir = migrationDirs.get(migrationExpected);
      if (migrationDir === undefined) {
        throw new Error(
          `no Vault agent renders the ${migrationExpected} migration secrets`,
        );
      }
      const mountedMigration = realmMountSource(service, MIGRATION_TARGET);
      if (mountedMigration !== migrationDir) {
        throw new Error(
          `${name} mounts ${String(mountedMigration)}, not the ${migrationExpected} migration secrets rendered by its Vault agent`,
        );
      }
      if (realmMountSource(service) !== undefined) {
        throw new Error(
          `${name} mounts the runtime realm, but a migration service mounts only its migration secrets (ADR-0246)`,
        );
      }
      if (migrationExpected === 'sandbox') {
        assertNoProviderErasure(name, environment);
      }
      checked.push(name);
      continue;
    }
    if (environment[CONNECTION_FILE] === undefined) continue;
    const declared = environment[SCOPE];
    if (declared === undefined) {
      throw new Error(
        `${name} loads runtime connections but declares no ${SCOPE}`,
      );
    }
    const expected = name.includes('sandbox') ? 'sandbox' : 'production';
    if (declared !== expected) {
      throw new Error(
        `${name} declares Runtime tier ${JSON.stringify(declared)}, expected ${expected}`,
      );
    }
    // Each tier mounts only the realm its own Vault agent renders (ADR-0244).
    const realmDir = realmDirs.get(expected);
    if (realmDir === undefined) {
      throw new Error(`no Vault agent renders the ${expected} realm`);
    }
    const mounted = realmMountSource(service);
    if (mounted !== realmDir) {
      throw new Error(
        `${name} mounts ${String(mounted)}, not the ${expected} realm rendered by its Vault agent`,
      );
    }
    if (declared === 'sandbox') {
      assertNoProviderErasure(name, environment);
      const production = services.app;
      const productionEnvironment =
        isRecord(production) && isRecord(production.environment)
          ? production.environment
          : {};
      for (const key of [
        'SEAWEEDFS_USER_ASSET_BUCKET',
        'SEAWEEDFS_USER_ASSET_STAGING_BUCKET',
      ]) {
        const bucket = environment[key];
        if (
          typeof bucket !== 'string' ||
          (bucket.length > 0 && bucket === productionEnvironment[key])
        ) {
          throw new Error(
            `${name} must use its Sandbox ${key}, distinct from Production`,
          );
        }
      }
    }
    checked.push(name);
  }
  if (checked.length === 0) {
    throw new Error('no service loads runtime connections');
  }
  const productionApp = services.app;
  const productionSlotB = services['app-slot-b'];
  if (isRecord(productionApp) && isRecord(productionSlotB)) {
    const appEnv = isRecord(productionApp.environment)
      ? productionApp.environment
      : {};
    const slotBEnv = isRecord(productionSlotB.environment)
      ? productionSlotB.environment
      : {};
    for (const key of ERASURE_PROVIDER_VARS) {
      if (appEnv[key] !== slotBEnv[key]) {
        throw new Error(`app and app-slot-b must agree on ${key}`);
      }
    }
  }
  // The postgres entrypoint's root phase searches and chowns PGDATA and
  // reads the superuser password file; without DAC_READ_SEARCH it
  // restart-loops on the 0700 data directory (#298).
  const postgres = services['aihub-postgres'];
  const expectedCaps = [
    'CHOWN',
    'DAC_READ_SEARCH',
    'FOWNER',
    'SETGID',
    'SETUID',
  ];
  const capDrop =
    isRecord(postgres) && Array.isArray(postgres.cap_drop)
      ? postgres.cap_drop
      : [];
  const capAdd =
    isRecord(postgres) && Array.isArray(postgres.cap_add)
      ? postgres.cap_add
      : [];
  if (
    !isRecord(postgres) ||
    capDrop.length !== 1 ||
    capDrop[0] !== 'ALL' ||
    capAdd.length !== expectedCaps.length ||
    !expectedCaps.every((cap) => capAdd.includes(cap))
  ) {
    throw new Error(
      `aihub-postgres must drop ALL and add exactly ${expectedCaps.join(', ')} (#298)`,
    );
  }
  return checked;
}

module.exports = { validateRuntimeTierCompose };

if (require.main === module) {
  try {
    const compose = /** @type {unknown} */ (
      JSON.parse(readFileSync(0, 'utf8'))
    );
    const checked = validateRuntimeTierCompose(compose);
    process.stdout.write(
      `production Compose Runtime tier declared by ${checked.length} services\n`,
    );
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
