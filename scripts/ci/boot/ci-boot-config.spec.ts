import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

import {
  loadRuntimeConfiguration,
  runtimeEnvironmentMetadata,
} from '@/config/runtime-configuration';
import { createAuthMfaCipher } from '@/modules/auth/mfa/infrastructure/auth-mfa-secret.cipher';
import { ConfiguredRuntimeSecretProvider } from '@/modules/secrets/infrastructure/configured-runtime-secret.provider';
import { loadRuntimeConnectionEnvironment } from '@/modules/secrets/infrastructure/runtime-connection.environment';
import { writeBootConfig } from './ci-boot-config.cjs';

const PRODUCTION_DEPLOYMENT_ONLY_VARIABLES = new Set([
  'AIHUB_IMAGE',
  'AIHUB_SANDBOX_ENABLED',
  'AIHUB_SANDBOX_WRITING_EMBED_SESSIONS_ENABLED',
  'AIHUB_ROUTE_WITHDRAWAL_PRODUCTION_ENABLED',
  'AIHUB_ROUTE_WITHDRAWAL_SANDBOX_ENABLED',
  'AIHUB_SANDBOX_APP_PORT',
  'AIHUB_SANDBOX_POSTGRES_ADMISSION_CONNECTIONS',
  'AIHUB_SANDBOX_SPEAKING_JOB_ORGANIZATION_BACKLOG_LIMIT',
  'AIHUB_SANDBOX_SPEAKING_JOB_ENVIRONMENT_BACKLOG_LIMIT',
  'AIHUB_SANDBOX_SPEAKING_JOB_DURATION_ESTIMATE_SECONDS',
  'AIHUB_SANDBOX_SENTRY_DSN',
  'AIHUB_DATABASE_NETWORK',
  'AIHUB_APP_PORT',
  'AIHUB_SOCKET_DIR',
  // The restore:evidence one-off's writable host directory (#2440).
  'AIHUB_EVIDENCE_HOST_DIR',
  // The deployment directory whose held fence marker it mounts (#2440).
  'AIHUB_DEPLOY_DIR',
  'CUSTOMER_WEB_SANDBOX_BASE_URL',
  'SEAWEEDFS_SANDBOX_USER_ASSET_BUCKET',
  'SEAWEEDFS_SANDBOX_USER_ASSET_STAGING_BUCKET',
  'SEAWEEDFS_SANDBOX_AUDIO_ASSET_BUCKET',
  'SEAWEEDFS_SANDBOX_CHART_STAGING_BUCKET',
  'SEAWEEDFS_SANDBOX_CHART_PUBLIC_BUCKET',
  'AIHUB_SANDBOX_CHART_PUBLIC_BASE_URL',
  'AIHUB_SANDBOX_WRITING_EMBED_BUNDLE_VERSION',
  // Only the Operator CLI erasure sweep reads these, not the Nest runtime schema (#2259, #2781).
  'AIHUB_WRITING_PRIVACY_ERASURE_URL',
  'AIHUB_SPEAKING_PRIVACY_ERASURE_URL',
  'VAULT_IMAGE',
  'VAULT_ADDR',
  'VAULT_CA_CERT_FILE',
  'VAULT_ROLE_ID_FILE',
  'VAULT_SECRET_ID_FILE',
  'AIHUB_RUNTIME_SECRETS_HOST_DIR',
  'VAULT_SANDBOX_ROLE_ID_FILE',
  'VAULT_SANDBOX_SECRET_ID_FILE',
  'AIHUB_SANDBOX_RUNTIME_SECRETS_HOST_DIR',
  'AIHUB_POSTGRES_SUPERUSER_PASSWORD_FILE',
  'AIHUB_MIGRATION_SECRETS_HOST_DIR',
  'AIHUB_SANDBOX_MIGRATION_SECRETS_HOST_DIR',
  'AIHUB_SANDBOX_REDIS_CONFIG_FILE',
  'AIHUB_PRODUCTION_REDIS_CONFIG_FILE',
  'AIHUB_PGBOUNCER_SECRETS_HOST_DIR',
  'AIHUB_PGBOUNCER_VAULT_ROLE_ID_FILE',
  'AIHUB_PGBOUNCER_VAULT_SECRET_ID_FILE',
]);

function readBootEnv(directory: string): NodeJS.Dict<string> {
  return parseEnv(readFileSync(join(directory, 'boot.env'), 'utf8'));
}

// The variable names under the production compose file's app environment
// anchor, read line by line: the anchor is flat `NAME: value` pairs.
function productionAppEnvironmentNames(): string[] {
  const lines = readFileSync('docker-compose.production.yml', 'utf8').split(
    /\r?\n/,
  );
  const start = lines.findIndex((line) => line.includes('&app-environment'));
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
    const match = /^ {2}([A-Z][A-Z0-9_]*):/.exec(line);
    if (match?.[1] === undefined) {
      break;
    }
    names.push(match[1]);
  }
  // The app service declares its own Runtime tier rather than inheriting it
  // from the shared anchor (ADR-0243).
  return [...names, 'AIHUB_RUNTIME_DATABASE_SCOPE'];
}

function productionServiceBlock(service: string): string | undefined {
  const compose = readFileSync('docker-compose.production.yml', 'utf8');
  return new RegExp(
    `^ {2}${service}:\\r?\\n((?: {4}.*\\r?\\n|\\r?\\n)+)`,
    'm',
  ).exec(compose)?.[1];
}

// Blue-green alternates the two Sandbox services, so a pin on only one of them
// would change the iframe with every deployment.
it.each(['app-sandbox', 'app-sandbox-slot-b'])(
  'pins its own Writing embed bundle on %s, falling back to the shared one',
  (service) => {
    expect(productionServiceBlock(service)).toContain(
      'AIHUB_WRITING_EMBED_BUNDLE_VERSION: ${AIHUB_SANDBOX_WRITING_EMBED_BUNDLE_VERSION:-${AIHUB_WRITING_EMBED_BUNDLE_VERSION:-}}',
    );
  },
);

it.each(['app-sandbox', 'app-sandbox-slot-b'])(
  'maps an independent admission reservation to the canonical runtime name on %s',
  (service) => {
    expect(productionServiceBlock(service)).toContain(
      'AIHUB_POSTGRES_ADMISSION_CONNECTIONS: ${AIHUB_SANDBOX_POSTGRES_ADMISSION_CONNECTIONS:-}',
    );
  },
);

describe('CI boot configuration', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'aihub-boot-'));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  // The files are only worth generating if the application's own loaders
  // accept them the way the production image reads them: agent-file source,
  // production node environment.
  it('writes secrets the runtime secret provider accepts in production', () => {
    writeBootConfig(directory);
    const env = readBootEnv(directory);

    const provider = new ConfiguredRuntimeSecretProvider({
      nodeEnv: env['NODE_ENV'],
      source: env['AIHUB_RUNTIME_SECRET_SOURCE'],
      secretsFile: join(directory, 'runtime-secrets.json'),
      values: {},
    });

    expect(env['NODE_ENV']).toBe('production');
    expect(env['AIHUB_WEB_SESSION_CLIENT_SECRET']).toBeUndefined();
    expect(provider.getSnapshot().webSession?.clientSecret).toBeTruthy();
    expect(provider.getSnapshot().userAccessJwt.privateKeyPem).toContain(
      'BEGIN PRIVATE KEY',
    );
  });

  it('writes connections the runtime connection loader accepts', () => {
    writeBootConfig(directory);
    const env: NodeJS.ProcessEnv = {
      ...readBootEnv(directory),
      AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: join(
        directory,
        'connection-secrets.json',
      ),
      AIHUB_EMAIL_WAL_SECRETS_FILE: join(directory, 'email-wal-secrets.json'),
    };

    loadRuntimeConnectionEnvironment({ env });

    expect(() => loadRuntimeConfiguration(env)).not.toThrow();
    expect(env['DATABASE_URL']).toMatch(/^postgres:\/\//);
    expect(env['REDIS_URL']).toMatch(/^redis:\/\//);
    expect(env['AIHUB_EMAIL_WAL_DATABASE_URL']).toMatch(/^postgres:\/\//);
    expect(env['AIHUB_SANDBOX_ASSERTION_PRIVATE_KEY']).toBeUndefined();
  });

  it('writes a separate MFA keyring the auth cipher accepts', () => {
    writeBootConfig(directory);
    const env = readBootEnv(directory);
    const cipher = createAuthMfaCipher({
      source: env['AIHUB_RUNTIME_SECRET_SOURCE'],
      secretsFile: join(directory, 'auth-mfa-secrets.json'),
      values: {},
    });
    const binding = { userId: 'usr_ci', factorId: 'mfa_ci' };
    const encrypted = cipher.encrypt('ci-boot-totp-secret', binding);

    expect(cipher.decrypt(encrypted.keyId, encrypted.ciphertext, binding)).toBe(
      'ci-boot-totp-secret',
    );
    expect(encrypted.ciphertext).not.toContain('ci-boot-totp-secret');
  });

  // The secret loaders above cannot see the non-secret variables; this keeps
  // them in step with what production actually sets.
  it('sets exactly the variables production sets for the app', () => {
    writeBootConfig(directory);

    expect(Object.keys(readBootEnv(directory)).sort()).toEqual(
      productionAppEnvironmentNames().sort(),
    );
  });

  it('keeps the local example and production app environment covered by the schema', () => {
    const localExampleNames = Object.keys(
      parseEnv(readFileSync('.env.example', 'utf8')),
    );
    expect(localExampleNames).toEqual(
      expect.arrayContaining(Object.keys(runtimeEnvironmentMetadata)),
    );
    for (const name of productionAppEnvironmentNames()) {
      expect(runtimeEnvironmentMetadata).toHaveProperty(name);
    }
    const productionExampleNames = Object.keys(
      parseEnv(readFileSync('.env.production.example', 'utf8')),
    );
    for (const name of productionExampleNames) {
      expect(
        Object.prototype.hasOwnProperty.call(
          runtimeEnvironmentMetadata,
          name,
        ) || PRODUCTION_DEPLOYMENT_ONLY_VARIABLES.has(name),
      ).toBe(true);
    }
  });

  it('sets a valid Customer Web URL for production startup', () => {
    writeBootConfig(directory);

    expect(readBootEnv(directory)['CUSTOMER_WEB_BASE_URL']).toBe(
      'https://customer.ci-boot.invalid',
    );
  });

  it('runs production migrations from the CI-published image', () => {
    const compose = readFileSync('docker-compose.production.yml', 'utf8');
    const appCommonStart = compose.indexOf('x-app-common: &app-common');
    const appCommonEnd = compose.indexOf(
      '\nx-app-database-networks:',
      appCommonStart,
    );
    const appCommon = compose.slice(appCommonStart, appCommonEnd);
    const blueGreen = readFileSync(
      'scripts/ops/blue-green/blue-green-host.sh',
      'utf8',
    );

    expect(appCommonStart).toBeGreaterThanOrEqual(0);
    expect(appCommonEnd).toBeGreaterThan(appCommonStart);
    expect(appCommon).not.toMatch(/^  build:/m);
    expect(blueGreen).toContain('run --pull always --no-deps --rm migrate');
    expect(blueGreen).toContain(
      'run --pull always --no-deps --rm migrate-sandbox',
    );
  });

  it('maps the sandbox Customer Web URL only to the sandbox app', () => {
    const compose = readFileSync('docker-compose.production.yml', 'utf8');
    const sandboxIndex = compose.indexOf('  app-sandbox:');
    const sandboxEnd = compose.indexOf('\nnetworks:', sandboxIndex);
    const sandboxService = compose.slice(sandboxIndex, sandboxEnd);

    expect(sandboxIndex).toBeGreaterThanOrEqual(0);
    expect(sandboxEnd).toBeGreaterThan(sandboxIndex);
    expect(sandboxService).toMatch(
      /CUSTOMER_WEB_BASE_URL:\s*\$\{CUSTOMER_WEB_SANDBOX_BASE_URL:-\}/,
    );
  });

  // Keep the Sandbox mint allowlist off Production; the guard also checks the
  // process scope and resolved request host before authentication.
  it('gives the sandbox organization allowlist to the sandbox app only', () => {
    const compose = readFileSync('docker-compose.production.yml', 'utf8');
    const sandboxIndex = compose.indexOf('  app-sandbox:');
    const sandboxEnd = compose.indexOf('\nnetworks:', sandboxIndex);

    expect(productionAppEnvironmentNames()).not.toContain(
      'AIHUB_SANDBOX_ORG_IDS',
    );
    expect(compose.slice(sandboxIndex, sandboxEnd)).toMatch(
      /AIHUB_SANDBOX_ORG_IDS:\s*\$\{AIHUB_SANDBOX_ORG_IDS:-\}/,
    );
  });

  it('gives the Sentry DSN to the sandbox app only (#465 pilot)', () => {
    const compose = readFileSync('docker-compose.production.yml', 'utf8');
    const sandboxIndex = compose.indexOf('  app-sandbox:');
    const sandboxEnd = compose.indexOf('\nnetworks:', sandboxIndex);

    expect(productionAppEnvironmentNames()).not.toContain('SENTRY_DSN');
    expect(
      compose
        .slice(sandboxIndex, sandboxEnd)
        .match(/SENTRY_DSN: \$\{AIHUB_SANDBOX_SENTRY_DSN:-\}/g),
    ).toHaveLength(2);
  });

  it('pins each compose service to its intended database scope and fails if the sandbox override is removed', () => {
    const compose = readFileSync('docker-compose.production.yml', 'utf8');
    const serviceBlock = (serviceName: string): string => {
      const start = compose.indexOf(`\n  ${serviceName}:\n`);
      expect(start).toBeGreaterThanOrEqual(0);
      const contentStart = start + 1;
      const tail = compose.slice(contentStart);
      const nextService = tail.search(/\n  [A-Za-z0-9_-]+:\s*$/m);
      return compose.slice(
        contentStart,
        nextService < 0 ? undefined : contentStart + nextService,
      );
    };

    // The shared anchor declares no tier, so no service inherits one (ADR-0243).
    const appEnvIndex = compose.indexOf('x-app-environment: &app-environment');
    const appServiceIndex = compose.indexOf('x-app-service: &app-service');
    const appEnvironment = compose.slice(appEnvIndex, appServiceIndex);
    expect(appEnvironment).not.toMatch(/^\s*AIHUB_RUNTIME_DATABASE_SCOPE:/m);

    // Production services declare production scope themselves
    for (const serviceName of ['migrate', 'app', 'app-slot-b']) {
      expect(serviceBlock(serviceName)).toContain('*app-environment');
      expect(serviceBlock(serviceName)).toMatch(
        /AIHUB_RUNTIME_DATABASE_SCOPE:\s*production/,
      );
    }

    // Sandbox services override to sandbox scope
    for (const serviceName of [
      'migrate-sandbox',
      'app-sandbox',
      'app-sandbox-slot-b',
    ]) {
      expect(serviceBlock(serviceName)).toMatch(
        /AIHUB_RUNTIME_DATABASE_SCOPE:\s*sandbox/,
      );
    }
  });

  it('mints fresh keys on every run, so none is ever committed', () => {
    const keys = (): string[] => [
      readFileSync(join(directory, 'runtime-secrets.json'), 'utf8'),
      readFileSync(join(directory, 'auth-mfa-secrets.json'), 'utf8'),
    ];
    writeBootConfig(directory);
    const [firstRuntime, firstMfa] = keys();
    writeBootConfig(directory);
    const [secondRuntime, secondMfa] = keys();

    expect(secondRuntime).not.toBe(firstRuntime);
    expect(secondMfa).not.toBe(firstMfa);
  });

  it('boots Production from a Production realm with no Sandbox field (ADR-0244)', () => {
    writeBootConfig(directory);
    const connection = readFileSync(
      join(directory, 'connection-secrets.json'),
      'utf8',
    );
    const emailWal = readFileSync(
      join(directory, 'email-wal-secrets.json'),
      'utf8',
    );

    expect(`${connection}${emailWal}`).not.toMatch(/sandbox/u);
  });
});
