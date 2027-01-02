import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { validatePgBouncerBundle } from './pgbouncer-budget.mjs';

const environment = process.env.AIHUB_VAULT_ENVIRONMENT;
const credentialsDirectory = process.env.AIHUB_VAULT_CREDENTIALS_DIR;
const allowedEnvironments = new Set([
  'development',
  'staging',
  'production',
  'sandbox',
]);
let applyStarted = false;

/** @param {string} message @returns {never} */
function fail(message) {
  const partialApplication = applyStarted
    ? '; prior Vault or Secret ID changes may already be partially applied'
    : '';
  console.error(`Vault provisioning failed: ${message}${partialApplication}`);
  process.exit(1);
}

if (process.env.AIHUB_VAULT_PROVISION_ALLOW !== 'true') {
  fail(
    'set AIHUB_VAULT_PROVISION_ALLOW=true for this explicit operator action',
  );
}

if (environment === undefined || !allowedEnvironments.has(environment)) {
  fail(
    'AIHUB_VAULT_ENVIRONMENT must be development, staging, production, or sandbox',
  );
}

if (
  credentialsDirectory === undefined ||
  credentialsDirectory.trim().length === 0
) {
  fail('AIHUB_VAULT_CREDENTIALS_DIR is required');
}

// The Agent logs in unattended with role_id AND secret_id. The secret_id is the
// per-Agent factor: a container that shares the host's Docker gateway has the
// role_id and the source address but not this file, so it cannot log in.
// secret_id_bound_cidrs stays as a second, off-host boundary.
//
// The CIDR must be the address Vault records as the request source, not the
// Agent container's IP. The Agent and Vault sit on different Docker networks,
// so Docker NATs every cross-network connection to the Vault-side gateway
// before Vault ever sees it. On the production host that is 172.16.2.1, and the
// Agent's own 172.16.7.x address is never observed by Vault. Read the value
// from a rejected login in the Vault audit log, not from `docker inspect`.
const agentCidr = process.env.AIHUB_VAULT_AGENT_CIDR?.trim();
if (agentCidr === undefined || !/^[\d./]+$/.test(agentCidr)) {
  fail(
    'AIHUB_VAULT_AGENT_CIDR must be the CIDR Vault records as the login source, for example 172.16.2.1/32',
  );
}

// The wrapping token is delivered to this operator session, never printed.
// The unwrapped value is written straight to the deployment secret channel.
const secretIdFile = process.env.AIHUB_VAULT_SECRET_ID_FILE?.trim();
if (secretIdFile === undefined || secretIdFile.length === 0) {
  fail('AIHUB_VAULT_SECRET_ID_FILE is required for the Agent Secret ID');
}

/** @param {string[]} args @param {string} label @param {NodeJS.ProcessEnv} [env] @returns {string} */
function runVault(args, label, env = process.env) {
  const result = spawnSync('vault', args, {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (result.status !== 0) {
    fail(`Vault command failed: ${label}`);
  }
  return result.stdout;
}

/** @param {string} roleName @param {string} quotaName @returns {void} */
function limitRoleLogins(roleName, quotaName) {
  runVault(
    [
      'write',
      `sys/quotas/rate-limit/${quotaName}`,
      'type=rate-limit',
      'path=auth/approle',
      `role=${roleName}`,
      'rate=12',
      'interval=1m',
      'block_interval=1m',
    ],
    'AppRole login rate limit',
  );
}

/** @param {string} roleName @param {string} destination @returns {void} */
function installSecretId(roleName, destination) {
  const wrapped = runVault(
    [
      'write',
      '-format=json',
      '-wrap-ttl=5m',
      '-f',
      `auth/approle/role/${roleName}/secret-id`,
    ],
    'AppRole Secret ID wrap',
  );
  /** @type {unknown} */
  let wrappedDocument;
  try {
    wrappedDocument = JSON.parse(wrapped);
  } catch {
    fail('wrapped AppRole Secret ID response did not return JSON');
  }
  const wrapInfo = isRecord(wrappedDocument)
    ? wrappedDocument.wrap_info
    : undefined;
  const wrapToken = isRecord(wrapInfo) ? wrapInfo.token : undefined;
  if (typeof wrapToken !== 'string' || wrapToken.length === 0) {
    fail('wrapped AppRole Secret ID response has no wrapping token');
  }

  const unwrapped = runVault(
    ['unwrap', '-format=json'],
    'AppRole Secret ID unwrap',
    { ...process.env, VAULT_TOKEN: wrapToken },
  );
  /** @type {unknown} */
  let unwrappedDocument;
  try {
    unwrappedDocument = JSON.parse(unwrapped);
  } catch {
    fail('unwrapped AppRole Secret ID response did not return JSON');
  }
  const data = isRecord(unwrappedDocument)
    ? unwrappedDocument.data
    : unwrappedDocument;
  const secretId = isRecord(data) ? data.secret_id : undefined;
  if (typeof secretId !== 'string' || secretId.trim().length === 0) {
    fail('unwrapped AppRole Secret ID response has no secret_id');
  }

  writeFileSync(destination, secretId, { mode: 0o600 });
  chmodSync(destination, 0o600);
}

/** @param {string} fileName @param {string[]} keys @param {string[]} [optionalKeys] @returns {string} */
function readBundle(fileName, keys, optionalKeys = []) {
  const path = join(credentialsDirectory, fileName);
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail(`credential bundle cannot be read: ${fileName}`);
  }

  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !keys.includes(key) && !optionalKeys.includes(key),
    ) ||
    keys.some(
      (key) => typeof value[key] !== 'string' || value[key].trim().length === 0,
    ) ||
    optionalKeys.some(
      (key) =>
        value[key] !== undefined &&
        (typeof value[key] !== 'string' || value[key].trim().length === 0),
    )
  ) {
    fail(`credential bundle has an invalid schema: ${fileName}`);
  }

  return path;
}

/** @param {string} path @param {string} policyName @returns {void} */
function validatePolicyInput(path, policyName) {
  /** @type {string} */
  let contents;
  try {
    contents = readFileSync(path, 'utf8');
  } catch {
    fail(`policy file cannot be read: ${policyName}`);
  }
  if (contents.trim().length === 0) {
    fail(`policy file is empty: ${policyName}`);
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const mounts = runVault(['auth', 'list', '-format=json'], 'auth list');
/** @type {unknown} */
let authMounts;
try {
  authMounts = JSON.parse(mounts);
} catch {
  fail('Vault auth list did not return JSON');
}
if (!isRecord(authMounts) || authMounts['approle/'] === undefined) {
  fail('auth/approle is not enabled; enable it in an operator session first');
}

const policyName = `aihub-${environment}-runtime`;
const policyPath = join(
  process.cwd(),
  'ops',
  'vault',
  'policies',
  `${policyName}.hcl`,
);

// Each realm holds only its own Runtime tier's connections, under the field
// names that tier reads, and only the Sandbox realm holds the sandbox assertion
// signer (ADR-0244). The Sandbox control-plane reader of Production records is
// a Shared connection held in the Sandbox realm alone.
const sandbox = environment === 'sandbox';
/** @param {string} field @returns {string} */
const tierField = (field) => (sandbox ? `sandbox_${field}` : field);

/** @type {Array<[string, string[], string, string[]?]>} */
const bundles = [
  [
    'ai-speaking.json',
    ['client_id', 'secret_key'],
    'ai-speaking',
    sandbox ? [] : ['privacy_erasure_token'],
  ],
  [
    'ai-writing.json',
    ['token'],
    'ai-writing',
    sandbox
      ? ['practice_preview_token']
      : ['practice_preview_token', 'privacy_erasure_token'],
  ],
  ['resend.json', ['api_key'], 'resend', ['webhook_secret']],
  ['user-access-jwt.json', ['private_key_pem', 'key_id'], 'user-access-jwt'],
  ['seaweedfs.json', ['access_key_id', 'secret_access_key'], 'seaweedfs'],
  // Owner (migration) URL only (ADR-0246); the runtime bundle holds the
  // runtime-role URL, never this one.
  [
    'database-migration.json',
    [sandbox ? 'sandbox_url' : 'url'],
    'database-migration',
  ],
  [
    'database.json',
    sandbox
      ? [
          'sandbox_url',
          'sandbox_control_plane_read_url',
          'sandbox_email_wal_url',
        ]
      : ['url', 'email_wal_url'],
    'database',
    [
      'pooler_url',
      'control_plane_pooler_url',
      'control_plane_read_pooler_url',
      'email_send_budget_pooler_url',
    ].map(tierField),
  ],
  [
    'redis.json',
    [tierField('url')],
    'redis',
    [tierField('identity_cache_hmac_key')],
  ],
  ...(sandbox
    ? /** @type {Array<[string, string[], string]>} */ ([
        [
          'sandbox-assertion.json',
          ['private_key_pem', 'key_id'],
          'sandbox-assertion',
        ],
      ])
    : []),
  ['email-outbox.json', ['current_key_id', 'keys'], 'email-outbox'],
  ['web-session.json', ['client_secret'], 'web-session'],
  ['auth-mfa.json', ['current_key_id', 'keys'], 'auth-mfa'],
  ['legacy-content-backend.json', ['internal_key'], 'legacy-content-backend'],
];

// ADR-0244 decision 6: Sandbox copies of Production values that the issuer has
// not yet replaced. Each closing sub-issue of #2374 (#2481-#2483) and #2375
// removes its own name; the list and decision 6 name the same credentials.
const copiedFromProduction = new Set([
  'ai-speaking',
  'ai-writing',
  'legacy-content-backend',
  'web-session',
]);
// Production has no Sandbox signer to compare against.
const sandboxOnlyBundles = new Set(['sandbox-assertion']);
// Both tiers may name their keys `k1`; only the key material must differ.
const keyIdentifierFields = new Set(['key_id', 'current_key_id']);

/** @param {string} value @returns {Record<string, unknown> | undefined} */
function parseRecord(value) {
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** @param {Record<string, unknown>} bundle @returns {string[]} */
function secretValues(bundle) {
  return Object.entries(bundle).flatMap(([field, value]) => {
    if (keyIdentifierFields.has(field) || typeof value !== 'string') {
      return [];
    }
    // email-outbox and auth-mfa carry their keys as a JSON object in a string,
    // so one carried-over key hides inside an otherwise different value.
    const nested = parseRecord(value);
    return nested === undefined
      ? [value]
      : Object.values(nested).filter((entry) => typeof entry === 'string');
  });
}

/** @param {string} bundleName @returns {Record<string, unknown>} */
function readProductionBundle(bundleName) {
  const output = runVault(
    ['kv', 'get', '-format=json', `secret/aihub/production/${bundleName}`],
    `Production bundle read (${bundleName})`,
  );
  const document = parseRecord(output);
  const data = isRecord(document?.data) ? document.data : undefined;
  // KV v2 nests the fields under data.data; KV v1 returns them under data.
  const fields = isRecord(data?.data) ? data.data : data;
  if (fields === undefined) {
    fail(`Production bundle read returned no fields (${bundleName})`);
  }
  return fields;
}

// A Sandbox bundle must not repeat a Production value under any field name:
// the tiers name their connection fields differently (ADR-0244 decisions 1, 8).
// Values are compared in memory and never printed.
/** @param {Array<{ bundleName: string, path: string }>} validated @returns {void} */
function refuseProductionCopies(validated) {
  /** @type {string[]} */
  const copies = [];
  for (const { bundleName, path } of validated) {
    if (
      copiedFromProduction.has(bundleName) ||
      sandboxOnlyBundles.has(bundleName)
    ) {
      continue;
    }
    const production = new Set(secretValues(readProductionBundle(bundleName)));
    // readBundle already proved the file is a JSON object.
    const bundle = parseRecord(readFileSync(path, 'utf8')) ?? {};
    for (const [field, value] of Object.entries(bundle)) {
      if (secretValues({ [field]: value }).some((v) => production.has(v))) {
        copies.push(`${bundleName}.${field}`);
      }
    }
  }
  if (copies.length > 0) {
    fail(
      `Sandbox bundle repeats a Production value (ADR-0244): ${copies.join(', ')}`,
    );
  }
}

// Preflight local inputs before the first Vault mutation or Secret ID
// replacement.
const validatedBundles = bundles.map(
  ([fileName, keys, bundleName, optionalKeys = []]) => ({
    bundleName,
    path: readBundle(fileName, keys, optionalKeys),
  }),
);
if (sandbox) {
  refuseProductionCopies(validatedBundles);
}

// The Production run provisions these connections, which both realms share.
const emailLimitsPath = sandbox
  ? undefined
  : readBundle(
      'email-limits.json',
      ['email_send_budget_url', 'email_send_rate_url'],
      ['breaker_recovery_url'],
    );

const poolerBundlePath = join(credentialsDirectory, 'database-pooler.json');
/** @type {{ secretIdFile: string, policyName: string, policyPath: string } | undefined} */
let poolerProvisioning;
if (existsSync(poolerBundlePath)) {
  /** @type {unknown} */
  let poolerBundle;
  try {
    poolerBundle = JSON.parse(readFileSync(poolerBundlePath, 'utf8'));
  } catch {
    fail('credential bundle cannot be read: database-pooler.json');
  }
  try {
    const runtimePoolMax = [
      'AIHUB_POSTGRES_POOL_MAX_RUNTIME',
      'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE',
      'AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ',
      'AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET',
    ].reduce((sum, name) => {
      const value = Number(process.env[name]);
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${name} is required when provisioning PgBouncer`);
      }
      return sum + value;
    }, 0);
    validatePgBouncerBundle(poolerBundle, runtimePoolMax);
  } catch (error) {
    fail(
      `credential bundle has an invalid schema: database-pooler.json (${error instanceof Error ? error.message : 'invalid budget'})`,
    );
  }

  const poolerSecretIdFile =
    process.env.AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE?.trim();
  if (poolerSecretIdFile === undefined || poolerSecretIdFile.length === 0) {
    fail(
      'AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE is required when provisioning PgBouncer',
    );
  }
  const poolerPolicyName = `aihub-${environment}-pgbouncer`;
  const poolerPolicyPath = join(
    process.cwd(),
    'ops',
    'vault',
    'policies',
    `${poolerPolicyName}.hcl`,
  );
  validatePolicyInput(poolerPolicyPath, poolerPolicyName);
  poolerProvisioning = {
    secretIdFile: poolerSecretIdFile,
    policyName: poolerPolicyName,
    policyPath: poolerPolicyPath,
  };
}

validatePolicyInput(policyPath, policyName);

applyStarted = true;
runVault(['policy', 'write', policyName, policyPath], 'policy write');
runVault(
  [
    'write',
    `auth/approle/role/${policyName}`,
    `token_policies=${policyName}`,
    'token_type=service',
    // No TTL and no use limit: the Agent holds the Secret ID as a durable file
    // and re-authenticates after restart or token revocation. A one-use value
    // would strand it after the first login (#193).
    'secret_id_ttl=0',
    'secret_id_num_uses=0',
    'token_ttl=1h',
    'token_max_ttl=24h',
    // The Secret ID is the per-Agent factor the shared host cannot supply from
    // the role_id and gateway address alone. The CIDR stays as a second,
    // off-host boundary.
    'bind_secret_id=true',
    `secret_id_bound_cidrs=${agentCidr}`,
  ],
  'AppRole provision',
);
limitRoleLogins(policyName, `aihub-${environment}-runtime-login`);
installSecretId(policyName, secretIdFile);

for (const { bundleName, path } of validatedBundles) {
  runVault(
    ['kv', 'put', `secret/aihub/${environment}/${bundleName}`, `@${path}`],
    `KV bundle write (${bundleName})`,
  );
}

if (emailLimitsPath !== undefined) {
  runVault(
    ['kv', 'put', 'secret/aihub/shared/email-limits', `@${emailLimitsPath}`],
    'KV bundle write (shared email limits)',
  );
}

if (poolerProvisioning !== undefined) {
  runVault(
    [
      'kv',
      'put',
      `secret/aihub/${environment}/database-pooler`,
      `@${poolerBundlePath}`,
    ],
    'KV bundle write (database-pooler)',
  );
  runVault(
    [
      'policy',
      'write',
      poolerProvisioning.policyName,
      poolerProvisioning.policyPath,
    ],
    'PgBouncer policy write',
  );
  runVault(
    [
      'write',
      `auth/approle/role/${poolerProvisioning.policyName}`,
      `token_policies=${poolerProvisioning.policyName}`,
      'token_type=service',
      'secret_id_ttl=0',
      'secret_id_num_uses=0',
      'token_ttl=1h',
      'token_max_ttl=24h',
      'bind_secret_id=true',
      `secret_id_bound_cidrs=${agentCidr}`,
    ],
    'PgBouncer AppRole provision',
  );
  limitRoleLogins(
    poolerProvisioning.policyName,
    `aihub-${environment}-pgbouncer-login`,
  );
  installSecretId(
    poolerProvisioning.policyName,
    poolerProvisioning.secretIdFile,
  );
}

console.log(`Vault provisioning completed for ${environment}`);
