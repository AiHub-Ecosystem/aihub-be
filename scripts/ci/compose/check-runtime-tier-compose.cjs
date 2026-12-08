const { readFileSync } = require('node:fs');

const SCOPE = 'AIHUB_RUNTIME_DATABASE_SCOPE';
const CONNECTION_FILE = 'AIHUB_RUNTIME_CONNECTION_SECRETS_FILE';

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
function realmMountSource(service) {
  const volumes =
    isRecord(service) && Array.isArray(service.volumes) ? service.volumes : [];
  for (const volume of volumes) {
    if (
      isRecord(volume) &&
      volume.target === '/run/secrets/aihub' &&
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
  }
  /** @type {string[]} */
  const checked = [];
  for (const [name, service] of Object.entries(services)) {
    const environment =
      isRecord(service) && isRecord(service.environment)
        ? service.environment
        : {};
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
    checked.push(name);
  }
  if (checked.length === 0) {
    throw new Error('no service loads runtime connections');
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
