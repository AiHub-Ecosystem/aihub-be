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
