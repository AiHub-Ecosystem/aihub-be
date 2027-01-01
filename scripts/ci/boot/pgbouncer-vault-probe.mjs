import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const TEMP = join(ROOT, 'temp');
const CI_TEMP = join(TEMP, 'ci');
/** @type {string | undefined} */
let vaultAddress;
const VAULT_TOKEN = 'root';
const VAULT_CONTAINER = 'aihub-ci-pgbouncer-vault';
const AGENT_CONTAINER = 'aihub-ci-pgbouncer-agent';
const PGBOUNCER_CONTAINER = 'aihub-ci-pgbouncer';
const POSTGRES_CONTAINER = 'aihub-ci-pgbouncer-probe-postgres';
const NETWORK = 'aihub-ci-pgbouncer-probe';
const VAULT_IMAGE =
  'hashicorp/vault:1.21.4@sha256:4e33b126a59c0c333b76fb4e894722462659a6bec7c48c9ee8cea56fccfd2569';
const PGBOUNCER_IMAGE =
  'edoburu/pgbouncer:v1.26.1-p0@sha256:488422e38cff912895d0d65d8963fcd306e6ac589a724398b6eb8e294e94d624';
const POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:a0aa83bb6b608d6d3471e79745b6be0fd25f09d1ae6a2ad87bb4b0074816ffbf';
/** @type {number | undefined} */
let pgbouncerHostPort;
const ROTATING_USER = 'aihub_ci_pgbouncer_both';
const ROTATION_A = 'rotation-A-"\\-password';
const ROTATION_B = 'rotation-B-"\\-password';
const ADMIN_A = 'admin-A-"\\-password';
const ADMIN_B = 'admin-B-"\\-password';
const STATS_A = 'stats-A-"\\-password';
const STATS_B = 'stats-B-"\\-password';
/** @typedef {{ username: string, password: string }} AppFixture */
/** @typedef {{ max_client_conn: number, admin_password: string, stats_password: string, databases: { aihub_db_lane: { host: string, port: number, database: string, max_db_connections: number, max_db_client_connections: number, users: AppFixture[] } } }} PgbouncerBundle */
/** @type {AppFixture[]} */
const APP_FIXTURES = [
  { username: 'aihub_ci_pgbouncer_simple', password: 'simple-password' },
  { username: 'aihub_ci_pgbouncer_quote', password: 'quote-"-password' },
  {
    username: 'aihub_ci_pgbouncer_backslash',
    password: 'backslash-\\-password',
  },
  { username: ROTATING_USER, password: ROTATION_A },
  { username: 'aihub_ci_pgbouncer_space', password: 'two words' },
  {
    username: 'aihub_ci_pgbouncer_symbols',
    password: 'less-< greater-> amp-&',
  },
  { username: 'aihub_ci_pgbouncer_unicode', password: 'unicode-雪-é' },
];
const VAULT_SECRET_PATH = 'secret/data/aihub/production/database-pooler';
const TEMPLATE_DIR = join(ROOT, 'ops', 'vault', 'templates');
const AGENT_CONFIG = join(ROOT, 'ops', 'vault', 'agent', 'aihub-pgbouncer.hcl');
const TEMPLATE_FILES = [
  'pgbouncer.ini.ctmpl',
  'pgbouncer-userlist.txt.ctmpl',
  'pgbouncer-metrics-credentials.json.ctmpl',
];

/** @type {string | undefined} */
let scratchDirectory;
/** @type {number | undefined} */
let postgresHostPort;
let stage = 'startup';
const uid = process.getuid?.() ?? 1000;
const gid = process.getgid?.() ?? uid;
const containerUser = `${uid}:${gid}`;

/**
 * @param {string[]} args
 * @param {boolean} [optional]
 * @returns {string}
 */
function docker(args, optional = false) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) {
    if (optional) return '';
    const stderr = result.stderr.trim();
    const detail =
      result.error?.message ??
      (stderr.length > 0 ? stderr : result.stdout.trim());
    throw new Error(
      detail.length > 0
        ? `Docker ${args[0] ?? 'unknown'} operation failed: ${detail}`
        : `Docker ${args[0] ?? 'unknown'} operation failed (${result.status})`,
    );
  }
  return result.stdout.trim();
}

/** @param {string} name */
function removeContainer(name) {
  docker(['rm', '--force', name], true);
}

/** @param {...string} segments */
function scratchPath(...segments) {
  if (scratchDirectory === undefined) {
    throw new Error('probe scratch directory is unavailable');
  }
  return join(scratchDirectory, ...segments);
}

/** @param {string} container @param {number} targetPort */
function publishedPort(container, targetPort) {
  const published = docker(['port', container, `${targetPort}/tcp`]);
  const match = /127\.0\.0\.1:(\d+)/.exec(published);
  if (match?.[1] === undefined) {
    throw new Error(`could not resolve the ${container} host port`);
  }
  return Number(match[1]);
}

/**
 * @param {string} path
 * @param {string} [method]
 * @param {unknown} [body]
 * @returns {Promise<unknown>}
 */
async function vaultRequest(path, method = 'GET', body) {
  if (vaultAddress === undefined) {
    throw new Error('Vault dev server has no host address');
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const requestBody = body === undefined ? undefined : JSON.stringify(body);
    const clientRequest = request(`${vaultAddress}/v1/${path}`, {
      method,
      timeout: 5000,
      headers: {
        'X-Vault-Token': VAULT_TOKEN,
        ...(requestBody === undefined
          ? {}
          : { 'content-type': 'application/json' }),
      },
    });
    clientRequest.on('timeout', () =>
      clientRequest.destroy(new Error('Vault dev request timed out')),
    );
    clientRequest.on('error', () =>
      rejectPromise(new Error('Vault dev request failed')),
    );
    clientRequest.on('response', (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        text += chunk;
      });
      response.on('end', () => {
        if (response.statusCode === undefined || response.statusCode >= 300) {
          rejectPromise(new Error('Vault dev request failed'));
        } else {
          resolvePromise(
            text === '' ? undefined : /** @type {unknown} */ (JSON.parse(text)),
          );
        }
      });
    });
    if (requestBody !== undefined) clientRequest.write(requestBody);
    clientRequest.end();
  });
}

/**
 * @param {() => boolean | Promise<boolean>} predicate
 * @param {string} message
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
async function waitUntil(predicate, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch {
      // Vault Agent and PgBouncer can be starting or replacing rendered files.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error(message);
}

/**
 * @param {AppFixture[]} appFixtures
 * @param {string} adminPassword
 * @param {string} statsPassword
 * @returns {PgbouncerBundle}
 */
function makeBundle(appFixtures, adminPassword, statsPassword) {
  return {
    max_client_conn: 64,
    admin_password: adminPassword,
    stats_password: statsPassword,
    databases: {
      aihub_db_lane: {
        host: POSTGRES_CONTAINER,
        port: 5432,
        database: 'aihub',
        max_db_connections: 2,
        max_db_client_connections: 64,
        users: appFixtures,
      },
    },
  };
}

/** @param {PgbouncerBundle} bundle */
async function writeBundle(bundle) {
  await vaultRequest(VAULT_SECRET_PATH, 'POST', { data: bundle });
}

/** @param {PgbouncerBundle} bundle */
async function startVault(bundle) {
  docker([
    'run',
    '--detach',
    '--name',
    VAULT_CONTAINER,
    '--network',
    NETWORK,
    '--publish',
    '127.0.0.1::8200',
    VAULT_IMAGE,
    'server',
    '-dev',
    '-dev-root-token-id=root',
    '-dev-listen-address=0.0.0.0:8200',
  ]);
  vaultAddress = `http://127.0.0.1:${publishedPort(VAULT_CONTAINER, 8200)}`;
  await waitUntil(async () => {
    await vaultRequest('sys/health');
    return true;
  }, 'Vault dev server did not start');
  await vaultRequest('sys/auth/approle', 'POST', { type: 'approle' });
  await vaultRequest('sys/policies/acl/aihub-ci-pgbouncer', 'PUT', {
    policy: `path "${VAULT_SECRET_PATH}" { capabilities = ["read"] }`,
  });
  await vaultRequest('auth/approle/role/aihub-ci-pgbouncer', 'POST', {
    token_policies: ['aihub-ci-pgbouncer'],
    token_ttl: '5m',
    secret_id_ttl: '5m',
    secret_id_num_uses: 2,
  });
  const role = /** @type {{ data: { role_id: string } }} */ (
    await vaultRequest('auth/approle/role/aihub-ci-pgbouncer/role-id')
  );
  const secret = /** @type {{ data: { secret_id: string } }} */ (
    await vaultRequest(
      'auth/approle/role/aihub-ci-pgbouncer/secret-id',
      'POST',
      {},
    )
  );
  writeFileSync(scratchPath('role_id'), `${role.data.role_id}\n`, {
    mode: 0o600,
  });
  writeFileSync(scratchPath('secret_id'), `${secret.data.secret_id}\n`, {
    mode: 0o600,
  });
  await writeBundle(bundle);
}

function startAgent() {
  const args = [
    'run',
    '--detach',
    '--name',
    AGENT_CONTAINER,
    '--network',
    NETWORK,
    '--user',
    containerUser,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--pids-limit',
    '50',
    '--memory',
    '256m',
    '--entrypoint',
    'vault',
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,size=32m,uid=${uid},gid=${gid},mode=0700`,
    '--env',
    'AIHUB_VAULT_ENVIRONMENT=production',
    '--env',
    `VAULT_ADDR=http://${VAULT_CONTAINER}:8200`,
    '--env',
    'SKIP_CHOWN=true',
    '--env',
    'SKIP_SETCAP=true',
    '--volume',
    `${scratchPath('role_id')}:/run/secrets/vault/role_id:ro`,
    '--volume',
    `${scratchPath('secret_id')}:/run/secrets/vault/secret_id:ro`,
    '--volume',
    `${AGENT_CONFIG}:/etc/aihub/vault/agent.hcl:ro`,
    ...TEMPLATE_FILES.flatMap((name) => [
      '--volume',
      `${join(TEMPLATE_DIR, name)}:/etc/aihub/vault/${name}:ro`,
    ]),
    '--volume',
    `${scratchPath('rendered')}:/run/secrets/pgbouncer`,
    VAULT_IMAGE,
    'agent',
    '-config=/etc/aihub/vault/agent.hcl',
    '-log-level=info',
  ];
  docker(args);
}

/** @param {string} value */
function quoteAuthValue(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

/** @param {PgbouncerBundle} bundle */
function renderedBundleMatches(bundle) {
  const userlist = readFileSync(
    scratchPath('rendered', 'userlist.txt'),
    'utf8',
  );
  const credentials = /** @type {{ password: string }} */ (
    JSON.parse(
      readFileSync(scratchPath('rendered', 'metrics-credentials.json'), 'utf8'),
    )
  );
  const appUsersMatch = bundle.databases.aihub_db_lane.users.every((user) =>
    userlist.includes(
      `${quoteAuthValue(user.username)} ${quoteAuthValue(user.password)}`,
    ),
  );
  return (
    appUsersMatch &&
    userlist.includes(
      `"aihub_pgbouncer_admin" ${quoteAuthValue(bundle.admin_password)}`,
    ) &&
    userlist.includes(
      `"aihub_pgbouncer_metrics" ${quoteAuthValue(bundle.stats_password)}`,
    ) &&
    credentials.password === bundle.stats_password
  );
}

function startPgBouncer() {
  const args = [
    'run',
    '--detach',
    '--name',
    PGBOUNCER_CONTAINER,
    '--network',
    NETWORK,
    '--publish',
    '127.0.0.1::5432',
    '--user',
    containerUser,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--pids-limit',
    '100',
    '--memory',
    '128m',
    '--env',
    'AUTH_FILE=/run/secrets/pgbouncer/userlist.txt',
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,size=16m,uid=${uid},gid=${gid},mode=0700`,
    '--tmpfs',
    `/var/run/pgbouncer:rw,noexec,nosuid,size=4m,uid=${uid},gid=${gid},mode=0700`,
    '--volume',
    `${scratchPath('rendered')}:/run/secrets/pgbouncer:ro`,
    '--volume',
    `${scratchPath('rendered')}:/etc/pgbouncer:ro`,
    '--entrypoint',
    '/usr/bin/pgbouncer',
    PGBOUNCER_IMAGE,
    '/etc/pgbouncer/pgbouncer.ini',
  ];
  docker(args);
  pgbouncerHostPort = publishedPort(PGBOUNCER_CONTAINER, 5432);
}

async function startPostgres() {
  docker([
    'run',
    '--detach',
    '--name',
    POSTGRES_CONTAINER,
    '--network',
    NETWORK,
    '--publish',
    '127.0.0.1::5432',
    '--env',
    'POSTGRES_USER=aihub',
    '--env',
    'POSTGRES_PASSWORD=change-me',
    '--env',
    'POSTGRES_DB=aihub',
    POSTGRES_IMAGE,
  ]);
  postgresHostPort = publishedPort(POSTGRES_CONTAINER, 5432);
  await waitUntil(async () => {
    const client = postgresClient();
    try {
      await client.connect();
      return true;
    } catch {
      return false;
    } finally {
      await client.end().catch(() => {});
    }
  }, 'isolated PostgreSQL fixture did not start');
}

function postgresClient() {
  if (postgresHostPort === undefined) {
    throw new Error('isolated PostgreSQL fixture has no host port');
  }
  return new Client({
    host: '127.0.0.1',
    port: postgresHostPort,
    database: 'aihub',
    user: 'aihub',
    password: 'change-me',
    connectionTimeoutMillis: 5000,
  });
}

/** @param {string} username @param {string} password */
async function updatePostgresPassword(username, password) {
  if (!/^[a-z][a-z0-9_]*$/.test(username)) {
    throw new Error('fixture PostgreSQL username is invalid');
  }
  const client = postgresClient();
  await client.connect();
  try {
    const { rows } =
      /** @type {import('pg').QueryResult<{ value: string | null }>} */ (
        await client.query('SELECT quote_literal($1) AS value', [password])
      );
    const passwordLiteral = rows[0]?.value;
    if (passwordLiteral === null || passwordLiteral === undefined)
      throw new Error('could not encode fixture password');
    await client.query(`ALTER ROLE ${username} PASSWORD ${passwordLiteral}`);
  } finally {
    await client.end();
  }
}

async function createPostgresRoles() {
  const client = postgresClient();
  await client.connect();
  try {
    for (const fixture of APP_FIXTURES) {
      if (!/^[a-z][a-z0-9_]*$/.test(fixture.username)) {
        throw new Error('fixture PostgreSQL username is invalid');
      }
      const { rows } =
        /** @type {import('pg').QueryResult<{ value: string | null }>} */ (
          await client.query('SELECT quote_literal($1) AS value', [
            fixture.password,
          ])
        );
      const passwordLiteral = rows[0]?.value;
      if (passwordLiteral === null || passwordLiteral === undefined)
        throw new Error('could not encode fixture password');
      const existing = await client.query(
        'SELECT 1 FROM pg_roles WHERE rolname = $1',
        [fixture.username],
      );
      await client.query(
        `${existing.rowCount === 0 ? 'CREATE ROLE' : 'ALTER ROLE'} ${fixture.username} LOGIN PASSWORD ${passwordLiteral}`,
      );
    }
  } finally {
    await client.end();
  }
}

/**
 * @param {{ username: string, password: string, database: string, query: string, succeeds: boolean }} options
 */
async function assertPgBouncerQuery({
  username,
  password,
  database,
  query,
  succeeds,
}) {
  if (pgbouncerHostPort === undefined) {
    throw new Error('isolated PgBouncer fixture has no host port');
  }
  const client = new Client({
    host: '127.0.0.1',
    port: pgbouncerHostPort,
    database,
    user: username,
    password,
    connectionTimeoutMillis: 2000,
  });
  let authenticated = false;
  let failureCode = 'none';
  try {
    await client.connect();
    await client.query(query);
    authenticated = true;
  } catch (error) {
    authenticated = false;
    if (
      error instanceof Error &&
      'code' in error &&
      typeof error.code === 'string'
    ) {
      failureCode = error.code;
    }
  } finally {
    await client.end().catch(() => {});
  }
  if (authenticated !== succeeds) {
    throw new Error(
      `PgBouncer authentication assertion failed for ${database} (code ${failureCode})`,
    );
  }
}

/** @param {PgbouncerBundle} bundle */
async function verifyInitialAuthentication(bundle) {
  for (const user of bundle.databases.aihub_db_lane.users) {
    await assertPgBouncerQuery({
      username: user.username,
      password: user.password,
      database: 'aihub_db_lane',
      query: 'SELECT 1',
      succeeds: true,
    });
  }
  await assertPgBouncerQuery({
    username: 'aihub_pgbouncer_admin',
    password: bundle.admin_password,
    database: 'pgbouncer',
    query: 'SHOW POOLS',
    succeeds: true,
  });
  await assertPgBouncerQuery({
    username: 'aihub_pgbouncer_metrics',
    password: bundle.stats_password,
    database: 'pgbouncer',
    query: 'SHOW STATS',
    succeeds: true,
  });
}

/** @param {PgbouncerBundle} initialBundle */
async function rotateAndVerify(initialBundle) {
  stage = 'synthetic credential rotation';
  const rotatedUsers = initialBundle.databases.aihub_db_lane.users.map(
    (user) =>
      user.username === ROTATING_USER
        ? { ...user, password: ROTATION_B }
        : user,
  );
  const rotatedBundle = makeBundle(rotatedUsers, ADMIN_B, STATS_B);
  await updatePostgresPassword(ROTATING_USER, ROTATION_B);
  await writeBundle(rotatedBundle);
  docker(['restart', AGENT_CONTAINER]);
  await waitUntil(
    () => renderedBundleMatches(rotatedBundle),
    'Vault Agent did not render rotated synthetic credentials',
  );
  docker(['restart', PGBOUNCER_CONTAINER]);
  pgbouncerHostPort = publishedPort(PGBOUNCER_CONTAINER, 5432);

  let lastRotationFailure = 'unknown connection error';
  try {
    await waitUntil(async () => {
      try {
        await assertPgBouncerQuery({
          username: ROTATING_USER,
          password: ROTATION_B,
          database: 'aihub_db_lane',
          query: 'SELECT 1',
          succeeds: true,
        });
        return true;
      } catch (error) {
        lastRotationFailure =
          error instanceof Error ? error.message : 'unknown connection error';
        return false;
      }
    }, 'PgBouncer did not accept the rotated application credential');
  } catch {
    throw new Error(
      `PgBouncer did not accept the rotated application credential: ${lastRotationFailure}`,
    );
  }
  await assertPgBouncerQuery({
    username: ROTATING_USER,
    password: ROTATION_A,
    database: 'aihub_db_lane',
    query: 'SELECT 1',
    succeeds: false,
  });
  await assertPgBouncerQuery({
    username: 'aihub_pgbouncer_admin',
    password: ADMIN_B,
    database: 'pgbouncer',
    query: 'SHOW POOLS',
    succeeds: true,
  });
  await assertPgBouncerQuery({
    username: 'aihub_pgbouncer_admin',
    password: ADMIN_A,
    database: 'pgbouncer',
    query: 'SHOW POOLS',
    succeeds: false,
  });
  await assertPgBouncerQuery({
    username: 'aihub_pgbouncer_metrics',
    password: STATS_B,
    database: 'pgbouncer',
    query: 'SHOW STATS',
    succeeds: true,
  });
  await assertPgBouncerQuery({
    username: 'aihub_pgbouncer_metrics',
    password: STATS_A,
    database: 'pgbouncer',
    query: 'SHOW STATS',
    succeeds: false,
  });
}

async function main() {
  stage = 'fixture setup';
  mkdirSync(CI_TEMP, { recursive: true });
  scratchDirectory = mkdtempSync(join(CI_TEMP, 'pgbouncer-vault-'));
  const renderedDirectory = join(scratchDirectory, 'rendered');
  mkdirSync(renderedDirectory, { mode: 0o700 });
  const initialBundle = makeBundle(APP_FIXTURES, ADMIN_A, STATS_A);

  removeContainer(PGBOUNCER_CONTAINER);
  removeContainer(AGENT_CONTAINER);
  removeContainer(VAULT_CONTAINER);
  removeContainer(POSTGRES_CONTAINER);
  docker(['network', 'rm', NETWORK], true);
  docker(['network', 'create', NETWORK]);
  stage = 'PostgreSQL fixture roles';
  await startPostgres();
  await createPostgresRoles();

  stage = 'Vault dev setup';
  await startVault(initialBundle);
  stage = 'Vault Agent rendering';
  startAgent();
  await waitUntil(
    () => renderedBundleMatches(initialBundle),
    'Vault Agent did not render the production PgBouncer templates',
  );

  stage = 'PgBouncer startup';
  startPgBouncer();
  await waitUntil(async () => {
    try {
      await assertPgBouncerQuery({
        username: APP_FIXTURES[0].username,
        password: APP_FIXTURES[0].password,
        database: 'aihub_db_lane',
        query: 'SELECT 1',
        succeeds: true,
      });
      return true;
    } catch {
      return false;
    }
  }, 'PgBouncer did not accept the first synthetic application credential');

  stage = 'application, admin, and stats authentication';
  await verifyInitialAuthentication(initialBundle);
  await rotateAndVerify(initialBundle);
}

function cleanup() {
  removeContainer(PGBOUNCER_CONTAINER);
  removeContainer(AGENT_CONTAINER);
  removeContainer(VAULT_CONTAINER);
  removeContainer(POSTGRES_CONTAINER);
  docker(['network', 'rm', NETWORK], true);
  if (scratchDirectory?.startsWith(`${CI_TEMP}${sep}`) === true) {
    rmSync(scratchDirectory, { recursive: true, force: true });
  }
  for (const directory of [CI_TEMP, TEMP]) {
    try {
      if (readdirSync(directory).length === 0) rmdirSync(directory);
    } catch {
      // The scratch root may not exist or may contain another CI artifact.
    }
  }
}

try {
  await main();
  console.log('PgBouncer Vault Agent template probe passed.');
} catch (error) {
  const detail = error instanceof Error ? error.message : 'unknown error';
  console.error(
    `PgBouncer Vault Agent template probe failed during ${stage}: ${detail}`,
  );
  process.exitCode = 1;
} finally {
  cleanup();
}
