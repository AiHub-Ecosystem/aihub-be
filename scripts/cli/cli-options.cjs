const { existsSync } = require('node:fs');
const path = require('node:path');

/**
 * Option parsers that are worth testing on their own.
 *
 * `cli.mjs` runs its `main()` on import, so nothing in it can be exercised
 * from a test. These live here instead: they decide how much an organization
 * is allowed to spend, which is the kind of value that should not be wrong
 * because nobody could check it.
 */
class CliUsageError extends Error {}

/** @returns {never} */
function usageError() {
  throw new CliUsageError('Invalid CLI arguments');
}

/**
 * A monthly request ceiling, or `null` for no ceiling.
 *
 * Zero is accepted and means "no requests at all", which is a legitimate way
 * to freeze an organization without revoking its keys. An absent option means
 * unlimited, matching the column's nullable default — so a quota is something
 * you opt into, and forgetting the flag never silently caps a real tenant.
 */
/** @param {ReadonlyMap<string, string>} options @param {string} name @returns {number | null} */
function quotaOption(options, name) {
  const raw = options.get(name);
  if (raw === undefined) {
    return null;
  }

  // `Number('')` is 0, so a blank value would otherwise read as "no requests
  // allowed" and freeze the organization the flag was meant to budget.
  const text = raw.trim();
  const value = Number(text);
  if (text.length === 0 || !Number.isInteger(value) || value < 0) {
    usageError();
  }

  return value;
}

/**
 * An explicit `true`/`false`. The argument parser only understands
 * `--name value` pairs, so there are no bare flags to accidentally invert,
 * and an unrecognised word is rejected rather than read as false.
 */
/** @param {ReadonlyMap<string, string>} options @param {string} name @param {boolean} [fallback] @returns {boolean} */
function booleanOption(options, name, fallback = false) {
  const raw = options.get(name);
  if (raw === undefined) {
    return fallback;
  }

  const value = raw.trim().toLowerCase();
  if (value !== 'true' && value !== 'false') {
    usageError();
  }

  return value === 'true';
}

/** @param {ReadonlyMap<string, string>} options @param {string} name @param {string} fallback @returns {string[]} */
function listOption(options, name, fallback) {
  const value = options.get(name) ?? fallback;
  const values = value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (values.length === 0) {
    usageError();
  }
  return values;
}

/** @param {ReadonlyMap<string, string>} options @param {string} name @param {string} fallback @returns {number} */
function positiveIntegerOption(options, name, fallback) {
  const raw = options.get(name) ?? fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    usageError();
  }
  return value;
}

/** The largest value the `integer` columns behind the terms can hold. */
const MAX_TERM_VALUE = 2_147_483_647;

/**
 * Parses one named term with the parser `org:create` uses, and names the
 * option when it is refused: this command takes five of them.
 */
/** @template T @param {string} name @param {string} expected @param {() => T} parse @returns {T} */
function termOption(name, expected, parse) {
  try {
    const value = parse();
    if (typeof value !== 'number' || value <= MAX_TERM_VALUE) return value;
  } catch (error) {
    if (!(error instanceof CliUsageError)) throw error;
  }
  throw new CliUsageError(`--${name} must be ${expected}`);
}

/**
 * The commercial terms an operator named. An unnamed term is absent, so it
 * stays untouched; `--monthly-quota none` removes the ceiling, because leaving
 * the option out cannot say that here.
 */
/** @param {ReadonlyMap<string, string>} options @returns {import('./cli-options.cjs').OrganizationTermsOptions} */
function organizationTermsOptions(options) {
  /** @type {{ -readonly [K in keyof import('./cli-options.cjs').OrganizationTermsOptions]: import('./cli-options.cjs').OrganizationTermsOptions[K] }} */
  const terms = {};
  if (options.has('entitlements')) {
    terms.entitlements = termOption(
      'entitlements',
      'a comma-separated list with at least one entitlement',
      () => listOption(options, 'entitlements', ''),
    );
  }
  if (options.has('rate-limit-rpm')) {
    terms.rateLimitRpm = termOption(
      'rate-limit-rpm',
      `an integer from 1 to ${MAX_TERM_VALUE}`,
      () => positiveIntegerOption(options, 'rate-limit-rpm', ''),
    );
  }
  if (options.has('max-concurrent')) {
    terms.maxConcurrent = termOption(
      'max-concurrent',
      `an integer from 1 to ${MAX_TERM_VALUE}`,
      () => positiveIntegerOption(options, 'max-concurrent', ''),
    );
  }
  if (options.has('monthly-quota')) {
    terms.monthlyRequestQuota = termOption(
      'monthly-quota',
      `an integer from 0 to ${MAX_TERM_VALUE}, or none for no ceiling`,
      () =>
        options.get('monthly-quota')?.trim().toLowerCase() === 'none'
          ? null
          : quotaOption(options, 'monthly-quota'),
    );
  }
  if (options.has('hard-stop')) {
    terms.hardStopOnQuota = termOption('hard-stop', 'true or false', () =>
      booleanOption(options, 'hard-stop'),
    );
  }
  if (Object.keys(terms).length === 0) {
    throw new CliUsageError(
      'org:set-terms needs at least one of --entitlements, --rate-limit-rpm, --max-concurrent, --monthly-quota, --hard-stop',
    );
  }
  return terms;
}

// The image ships dist/ but not src/; a checkout may not be built yet.
const builtEnvironmentPath = path.join(
  __dirname,
  '../../dist/common/request-context/aihub-environment.js',
);
const { AIHUB_ENVIRONMENTS } =
  /** @type {typeof import('../../src/common/request-context/aihub-environment')} */ (
    require(
      existsSync(builtEnvironmentPath)
        ? builtEnvironmentPath
        : '../../src/common/request-context/aihub-environment.ts',
    )
  );

/** @param {string} name @returns {string} */
function environmentRequiredMessage(name) {
  const valid = AIHUB_ENVIRONMENTS.join(', ');
  return `--${name} is required and must be one of: ${valid}`;
}

/**
 * The one environment a new key is bound to (ADR-0095). A list is refused:
 * every newly issued key has exactly one environment, so there is no shared
 * multi-environment prefix to issue it under.
 */
/**
 * @param {string} value
 * @param {string} source
 * @returns {import('../../src/common/request-context/aihub-environment').AihubEnvironment}
 */
function environmentValue(value, source) {
  const normalized = value.trim();
  const valid = AIHUB_ENVIRONMENTS.join(', ');
  const environment = AIHUB_ENVIRONMENTS.find(
    (candidate) => candidate === normalized,
  );
  if (environment === undefined) {
    throw new CliUsageError(`${source} must be one of: ${valid}`);
  }
  return environment;
}

/**
 * @param {ReadonlyMap<string, string>} options
 * @param {string} name
 * @returns {import('../../src/common/request-context/aihub-environment').AihubEnvironment}
 */
function environmentOption(options, name) {
  const value = options.get(name)?.trim();
  // No default: a forgotten --envs must never issue a Production key (#435).
  if (value === undefined || value.length === 0) {
    throw new CliUsageError(environmentRequiredMessage(name));
  }
  return environmentValue(value, `--${name}`);
}

module.exports = {
  CliUsageError,
  usageError,
  quotaOption,
  booleanOption,
  listOption,
  positiveIntegerOption,
  organizationTermsOptions,
  environmentValue,
  environmentOption,
  environmentRequiredMessage,
};
