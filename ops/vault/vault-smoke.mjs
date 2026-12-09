import { spawnSync } from 'node:child_process';
import process from 'node:process';

const environment = process.env.AIHUB_VAULT_ENVIRONMENT;
const allowedEnvironments = new Set([
  'development',
  'staging',
  'production',
  'sandbox',
]);

/** @param {string} message @returns {never} */
function fail(message) {
  console.error(`Vault smoke test failed: ${message}`);
  process.exit(1);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

if (process.env.AIHUB_VAULT_SMOKE_ALLOW !== 'true') {
  fail('set AIHUB_VAULT_SMOKE_ALLOW=true to run this opt-in check');
}

if (process.env.AIHUB_VAULT_SMOKE_AUTH_METHOD !== 'approle') {
  fail('set AIHUB_VAULT_SMOKE_AUTH_METHOD=approle to prove AppRole provenance');
}

if (environment === undefined || !allowedEnvironments.has(environment)) {
  fail(
    'AIHUB_VAULT_ENVIRONMENT must be development, staging, production, or sandbox',
  );
}

/** @param {string[]} args @returns {import('node:child_process').SpawnSyncReturns<string>} */
function runVault(args) {
  return spawnSync('vault', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

const lookup = runVault(['token', 'lookup', '-format=json']);
if (lookup.status !== 0) {
  fail('the Vault CLI could not authenticate the current session');
}

/** @type {unknown} */
let lookupDocument;
try {
  lookupDocument = JSON.parse(lookup.stdout);
} catch {
  fail('the Vault token lookup did not return JSON');
}

if (!isRecord(lookupDocument)) {
  fail('the Vault token lookup returned an invalid document');
}
const lookupDataValue = lookupDocument.data ?? lookupDocument;
if (!isRecord(lookupDataValue)) {
  fail('the Vault token lookup returned invalid token data');
}
const lookupData = lookupDataValue;
const policies = Array.isArray(lookupData.policies)
  ? /** @type {unknown[]} */ (lookupData.policies)
  : [];
if (policies.includes('root') || lookupData.ttl === 0) {
  fail('refusing to run with a root or non-expiring token');
}

const bundleNames = [
  'ai-speaking',
  'ai-writing',
  'user-access-jwt',
  'resend',
  'seaweedfs',
  'database',
  'database-migration',
  'redis',
  'auth-mfa',
];
// Only the Sandbox realm holds the sandbox assertion signer (ADR-0244).
if (environment === 'sandbox') bundleNames.push('sandbox-assertion');
const requiredPaths = bundleNames.map(
  (name) => `secret/aihub/${environment}/${name}`,
);

for (const path of requiredPaths) {
  const result = runVault(['kv', 'get', '-format=json', path]);
  if (result.status !== 0) {
    fail(`the runtime identity cannot read ${path}`);
  }

  const capabilities = runVault([
    'token',
    'capabilities',
    path.replace(/^secret\//, 'secret/data/'),
  ]);
  if (
    capabilities.status !== 0 ||
    capabilities.stdout.trim().toLowerCase() !== 'read'
  ) {
    fail(`the runtime identity has broader-than-read access to ${path}`);
  }
}

const metadataPath = `secret/aihub/${environment}/ai-speaking`;
const metadata = runVault([
  'kv',
  'metadata',
  'get',
  '-format=json',
  metadataPath,
]);
if (metadata.status === 0) {
  fail(
    'the runtime identity can read KV metadata; policy is broader than required',
  );
}

// Each Runtime tier's identity is denied every path of the other (ADR-0244).
const otherTier =
  environment === 'sandbox'
    ? 'production'
    : environment === 'production'
      ? 'sandbox'
      : undefined;
if (otherTier !== undefined) {
  for (const name of [...bundleNames, 'sandbox-assertion']) {
    const path = `secret/data/aihub/${otherTier}/${name}`;
    const capabilities = runVault(['token', 'capabilities', path]);
    if (
      capabilities.status !== 0 ||
      capabilities.stdout.trim().toLowerCase() !== 'deny'
    ) {
      fail(`the runtime identity can access ${path}`);
    }
  }
}

const unrelatedPath = `secret/data/aihub/${environment}/unrelated`;
const unrelatedCapabilities = runVault([
  'token',
  'capabilities',
  unrelatedPath,
]);
if (
  unrelatedCapabilities.status !== 0 ||
  unrelatedCapabilities.stdout.trim().toLowerCase() !== 'deny'
) {
  fail('the runtime identity can access an unrelated data path');
}

const unrelatedMetadataPath = `secret/metadata/aihub/${environment}/unrelated`;
const unrelatedMetadataCapabilities = runVault([
  'token',
  'capabilities',
  unrelatedMetadataPath,
]);
if (
  unrelatedMetadataCapabilities.status !== 0 ||
  unrelatedMetadataCapabilities.stdout.trim().toLowerCase() !== 'deny'
) {
  fail('the runtime identity can access unrelated KV metadata');
}

console.log(
  `Vault smoke test passed for ${environment}: required data paths readable, the other tier and unrelated data denied, and metadata denied`,
);
