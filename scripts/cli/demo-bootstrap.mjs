import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';

/**
 * One-shot demo setup: creates an organization, registers the demo signing
 * key, issues an API key, and appends both credentials to `.env` so
 * `bun run dev:assertion` and a curl call work immediately afterwards.
 *
 *   bun run demo:bootstrap "Acme Edu"
 *
 * Wraps `scripts/cli/cli.mjs` rather than talking to Postgres itself, so the
 * onboarding logic stays in one place. Needs DATABASE_URL reachable.
 */

const ENV_FILE = '.env';
const JWKS_FILE = 'demo-jwks.json';
const SCOPES = 'writing.grade,speaking.grade';
const ENTITLEMENTS = 'writing,speaking';

if (existsSync(ENV_FILE)) {
  loadEnvFile(ENV_FILE);
}

const name = process.argv[2] ?? 'Demo Org';
const issuer = process.env.DEMO_ASSERTION_ISSUER ?? 'https://demo.acme.edu';
const environment = process.env.DEMO_ENVIRONMENT ?? 'development';
// The operator's own active AIHUB User Account. Identity and key writes record it as the
// actor of the audit event, so it must exist before anything is created.
const actor = process.env.DEMO_OPERATOR_USERNAME?.trim() ?? '';

/** @param {string[]} args @returns {string} */
function run(args) {
  try {
    // stdout captured, stderr inherited so the CLI's own errors stay visible.
    return execFileSync('node', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }).trim();
  } catch {
    // The child already printed why. A Node stack trace on top of that only
    // buries it, and the usual cause is simply that Postgres is not running.
    console.error(
      `\n${args[0]} failed. Is PostgreSQL up and DATABASE_URL set? Try: docker compose up -d && bun run migrate`,
    );
    process.exit(1);
  }
}

/** @param {...string} args @returns {string} */
function cli(...args) {
  return run(['scripts/cli/cli.mjs', ...args]);
}

if (
  existsSync(ENV_FILE) &&
  readFileSync(ENV_FILE, 'utf8').includes('DEMO_API_KEY=')
) {
  // Re-running would orphan the previous org and leave two keys in the
  // database with only one of them recorded anywhere.
  console.error(
    `${ENV_FILE} already has DEMO_API_KEY. Remove that line (and DEMO_ORG_ID) first if you want a fresh demo organization.`,
  );
  process.exit(2);
}

if (actor.length === 0) {
  // Checked before `org:create`, so a missing actor cannot orphan an
  // organization that the later `key:create` would then refuse to serve.
  console.error(
    'DEMO_OPERATOR_USERNAME is required: the username of an active AIHUB User Account, recorded as the actor of the key issuance.',
  );
  process.exit(2);
}

// Signs once to force the key pair and JWKS to exist before identity:set.
const assertion = run(['scripts/cli/dev-sign-assertion.mjs']);

const organizationId = cli(
  'org:create',
  '--name',
  name,
  '--entitlements',
  ENTITLEMENTS,
);

cli(
  'identity:set',
  '--org',
  organizationId,
  '--actor',
  actor,
  '--issuer',
  issuer,
  '--public-keys-file',
  `./${JWKS_FILE}`,
);

const apiKey = cli(
  'key:create',
  '--org',
  organizationId,
  '--actor',
  actor,
  '--name',
  `${name} demo`,
  '--scopes',
  SCOPES,
  '--envs',
  environment,
);

appendFileSync(
  ENV_FILE,
  `\n# Written by scripts/cli/demo-bootstrap.mjs on ${new Date().toISOString()}\nDEMO_ORG_ID=${organizationId}\nDEMO_API_KEY=${apiKey}\n`,
);

console.error(
  `\nOrganization ${organizationId} ready. Credentials appended to ${ENV_FILE}.`,
);
console.error(`X-API-Key:        ${apiKey}`);
console.error(`X-User-Identity: ${assertion}`);
console.error('\nNew assertions later: bun run dev:assertion');
