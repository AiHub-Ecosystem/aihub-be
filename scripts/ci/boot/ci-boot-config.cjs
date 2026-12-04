#!/usr/bin/env node
/**
 * Writes the throwaway configuration the production image needs to boot, for
 * the CI image boot check (docs/operations/ci-boot-check.md).
 *
 *   node scripts/ci/boot/ci-boot-config.cjs <directory>
 *
 * Produces, in <directory>:
 * - runtime-secrets.json, connection-secrets.json, and email-wal-secrets.json, in the shapes the Vault
 *   templates under ops/vault/templates render, mounted read-only at
 *   /run/secrets/aihub as in production;
 * - boot.env, the non-secret variables docker-compose.production.yml sets for
 *   the app, for `docker run --env-file`.
 *
 * Every value is fake. Hosts use the reserved .invalid domain and nothing is
 * contacted at boot. The signing keys are minted on every run, so no private
 * key, fake or not, is ever committed. This file is the source of truth for
 * the minimum configuration a boot needs: when a loader starts requiring a new
 * value, scripts/ci/boot/ci-boot-config.spec.ts fails until it is added here.
 */

const { generateKeyPairSync, randomBytes } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const SECRETS_MOUNT = '/run/secrets/aihub';
const FAKE = 'ci-boot-fake';
// The runtime secret loader refuses a BFF client secret shorter than 32 bytes.
const FAKE_WEB_SESSION_CLIENT_SECRET =
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const DATABASE_URL = 'postgres://ci-boot:ci-boot@database.invalid:5432/aihub';

/** @param {import('node:crypto').KeyObject} key */
function privateKeyPem(key) {
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function runtimeSecrets() {
  return {
    'ai-speaking': { client_id: FAKE, secret_key: FAKE },
    'ai-writing': { token: FAKE },
    // Release N boots with the existing Vault shape before N+1 renders the key.
    resend: { api_key: FAKE },
    'user-access-jwt': {
      private_key_pem: privateKeyPem(
        generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
      ),
      key_id: FAKE,
    },
    'web-session': { client_secret: FAKE_WEB_SESSION_CLIENT_SECRET },
    seaweedfs: { access_key_id: FAKE, secret_access_key: FAKE },
    'email-outbox': {
      current_key_id: FAKE,
      keys: { [FAKE]: Buffer.alloc(32, 1).toString('base64') },
    },
  };
}

function connectionSecrets() {
  // Unresolvable on purpose: the boot opens no connection, and a check that
  // needed one would stop answering only "does this artifact start".
  const redis = 'redis://cache.invalid:6379';
  return {
    database: {
      url: DATABASE_URL,
      sandbox_url: DATABASE_URL,
      sandbox_control_plane_read_url: DATABASE_URL,
      email_send_budget_url: DATABASE_URL,
    },
    redis: {
      url: redis,
      sandbox_url: redis,
      email_send_rate_url: 'redis://cache.invalid/2',
    },
    'sandbox-assertion': {
      private_key_pem: privateKeyPem(
        generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey,
      ),
      key_id: FAKE,
    },
  };
}

function authMfaSecrets() {
  return {
    current_key_id: FAKE,
    keys: { [FAKE]: randomBytes(32).toString('base64') },
  };
}

// Mirrors the app environment in docker-compose.production.yml.
const BOOT_ENVIRONMENT = {
  NODE_ENV: 'production',
  PORT: '3000',
  UV_THREADPOOL_SIZE: '4',
  AIHUB_AUTH_ARGON2_MAX_CONCURRENCY: '2',
  AIHUB_QUOTA_SCRUBBER_INTERVAL_MS: '300000',
  AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_ABS: '0',
  AIHUB_QUOTA_SCRUBBER_DRIFT_THRESHOLD_PERCENT: '5',
  OTEL_SERVICE_NAME: 'aihub-be',
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
  AIHUB_ALLOW_UNAUTHENTICATED_DEV: 'false',
  AIHUB_RUNTIME_SECRET_SOURCE: 'agent-file',
  AIHUB_RUNTIME_SECRETS_FILE: `${SECRETS_MOUNT}/runtime-secrets.json`,
  AIHUB_AUTH_MFA_SECRETS_FILE: `${SECRETS_MOUNT}/auth-mfa-secrets.json`,
  AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: `${SECRETS_MOUNT}/connection-secrets.json`,
  AIHUB_EMAIL_WAL_SECRETS_FILE: `${SECRETS_MOUNT}/email-wal-secrets.json`,
  AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
  AIHUB_DATABASE_POOLER_ENABLED: 'false',
  AIHUB_POSTGRES_POOL_MAX_RUNTIME: '',
  AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE: '',
  AIHUB_POSTGRES_POOL_MAX_CONTROL_PLANE_READ: '',
  AIHUB_POSTGRES_POOL_MAX_EMAIL_DAILY_BUDGET: '',
  AIHUB_EMAIL_SEND_RATE_LIMIT: '1',
  AIHUB_EMAIL_SEND_RATE_DURATION_MS: '1000',
  AIHUB_EMAIL_DAILY_SEND_BUDGET: '80',
  AIHUB_USER_ACCESS_ISSUER: 'https://api.ci-boot.invalid',
  AIHUB_DPOP_MODE: 'off',
  AIHUB_TRUSTED_PROXY_IP: '127.0.0.1',
  AIHUB_PRODUCTION_HOST: 'api.ci-boot.invalid',
  AIHUB_STAGING_HOST: 'staging.ci-boot.invalid',
  AIHUB_DEVELOPMENT_HOST: 'development.ci-boot.invalid',
  AIHUB_SANDBOX_HOST: 'sandbox.ci-boot.invalid',
  AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID: '',
  AIHUB_SANDBOX_TRIAL_APPROVED_MONTH: '',
  AIHUB_SELF_SERVE_MONTHLY_REQUEST_QUOTA: '100',
  AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT: '500',
  AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT: '10',
  AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE: '100',
  AIHUB_SANDBOX_ORGANIZATION_MAX_CONCURRENT: '1',
  AIHUB_SANDBOX_ENVIRONMENT_MAX_CONCURRENT: '10',
  AIHUB_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT: '6',
  AIHUB_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT: '12',
  AIHUB_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS: '300',
  DOWNSTREAM_AI_WRITING_URL: 'http://writing.ci-boot.invalid',
  DOWNSTREAM_AI_SPEAKING_URL: 'http://speaking.ci-boot.invalid',
  RESEND_FROM: 'AIHUB <no-reply@ci-boot.invalid>',
  CUSTOMER_WEB_BASE_URL: 'https://customer.ci-boot.invalid',
  SEAWEEDFS_USER_ASSET_BUCKET: '',
  SEAWEEDFS_AUDIO_ASSET_BUCKET: '',
  SEAWEEDFS_CHART_STAGING_BUCKET: '',
  SEAWEEDFS_USER_ASSET_STAGING_BUCKET: '',
  SEAWEEDFS_CHART_PUBLIC_BUCKET: '',
  AIHUB_CHART_PUBLIC_BASE_URL: '',
};

/** @param {string} directory */
function writeBootConfig(directory) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'runtime-secrets.json'),
    JSON.stringify(runtimeSecrets()),
  );
  writeFileSync(
    path.join(directory, 'connection-secrets.json'),
    JSON.stringify(connectionSecrets()),
  );
  writeFileSync(
    path.join(directory, 'email-wal-secrets.json'),
    JSON.stringify({
      email_wal_url: DATABASE_URL,
      sandbox_email_wal_url: DATABASE_URL,
    }),
  );
  writeFileSync(
    path.join(directory, 'auth-mfa-secrets.json'),
    JSON.stringify(authMfaSecrets()),
  );
  writeFileSync(
    path.join(directory, 'boot.env'),
    Object.entries(BOOT_ENVIRONMENT)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n')
      .concat('\n'),
  );
}

module.exports = { writeBootConfig };

if (require.main === module) {
  const directory = process.argv[2];
  if (directory === undefined) {
    console.error('usage: node scripts/ci/boot/ci-boot-config.cjs <directory>');
    process.exit(2);
  }
  writeBootConfig(directory);
}
