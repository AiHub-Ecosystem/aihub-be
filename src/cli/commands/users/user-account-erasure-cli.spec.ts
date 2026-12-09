import { execFile } from 'node:child_process';

const ACCOUNT_ID = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const preload = `import { registerHooks } from 'node:module';
registerHooks({
  resolve(name, context, next) {
    return name === 'pg' && context.parentURL?.endsWith('/scripts/cli/cli.mjs')
      ? { url: 'fixture:pg', shortCircuit: true } : next(name, context);
  },
  load(url, context, next) {
    if (url !== 'fixture:pg') return next(url, context);
    return { format: 'module', shortCircuit: true, source: \`export class Pool {
      constructor(options) {
        if (options.connectionString !== 'postgres://unused/runtime') throw new Error('wrong database source');
      }
      async query(sql) {
        if (!sql.startsWith('SELECT current_database()')) throw new Error('unexpected mutation');
        return { rows: [{ database: process.env.CLI_TEST_DATABASE, host: '127.0.0.1', port: 5432, database_now: new Date() }] };
      }
      async end() {}
    }\` };
  }
});`;

async function preview(
  env: NodeJS.ProcessEnv = {},
  tail: readonly string[] = ['--target', 'sandbox', '--reviewed', 'true'],
  dryRun = true,
) {
  return new Promise<{ status: number; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        'node',
        [
          `--import=data:text/javascript,${encodeURIComponent(preload)}`,
          'scripts/cli/cli.mjs',
          'user:erase',
          '--user',
          ACCOUNT_ID,
          '--dry-run',
          String(dryRun),
          ...tail,
        ],
        {
          timeout: 20_000,
          env: {
            ...process.env,
            DATABASE_URL: 'postgres://unused/runtime',
            CONTROL_PLANE_DATABASE_URL: 'postgres://unused/control-plane',
            AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
            AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
            SEAWEEDFS_USER_ASSET_BUCKET: 'aihub-sandbox-user-assets',
            CLI_TEST_DATABASE: 'aihub_sandbox',
            ...env,
          },
        },
        (error, stdout, stderr) => {
          resolve({
            status:
              typeof error?.code === 'number'
                ? error.code
                : error === null
                  ? 0
                  : 1,
            stdout,
            stderr,
          });
        },
      );
    },
  );
}

it('previews Sandbox erasure using its runtime database and bucket', async () => {
  const result = await preview();
  expect(result.stderr).toContain('operator_cli_preview');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(ACCOUNT_ID);
  expect(result.stderr).toContain('"database":"aihub_sandbox"');
  expect(result.stderr).toContain('"runtime_scope":"sandbox"');
  expect(result.stderr).toContain('"bucket":"aihub-sandbox-user-assets"');
});

it.each([
  [
    { AIHUB_RUNTIME_DATABASE_SCOPE: '' },
    'incompatible with database deployment',
  ],
  [
    { AIHUB_RUNTIME_DATABASE_SCOPE: 'production' },
    'incompatible with database deployment',
  ],
  [
    { SEAWEEDFS_USER_ASSET_BUCKET: 'aihub-user-assets' },
    'Avatar bucket does not match',
  ],
  [{ SEAWEEDFS_USER_ASSET_BUCKET: '' }, 'Avatar bucket does not match'],
  [
    { CLI_TEST_DATABASE: 'aihub' },
    'database target is production, not sandbox',
  ],
  [
    { CLI_TEST_DATABASE: 'unknown_database' },
    'database deployment cannot be identified',
  ],
])(
  'refuses unsafe erasure configuration %j before preview',
  async (env, message) => {
    const result = await preview(env);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain('operator_cli_preview');
  },
);

it.each([
  [[], 'requires --reviewed true'],
  [['--reviewed', 'false'], 'requires --reviewed true'],
  [['--reviewed', 'true'], 'requires an explicit --target'],
])('requires explicit operator confirmation %j', async (tail, message) => {
  const result = await preview({}, tail);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
});

it('retains the Production runtime erasure preview', async () => {
  const result = await preview(
    {
      CLI_TEST_DATABASE: 'aihub',
      AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
      SEAWEEDFS_USER_ASSET_BUCKET: 'aihub-user-assets',
    },
    ['--target', 'production', '--reviewed', 'true'],
  );
  expect(result.status).toBe(0);
  expect(result.stderr).toContain('"database":"aihub"');
  expect(result.stderr).toContain('"runtime_scope":"production"');
  expect(result.stderr).toContain('"bucket":"aihub-user-assets"');
});

it('allows the named test database without a deployed target', async () => {
  const result = await preview({ CLI_TEST_DATABASE: 'aihub_sandbox_db_lane' }, [
    '--reviewed',
    'true',
  ]);
  expect(result.status).toBe(0);
  expect(result.stderr).toContain('operator_cli_preview');
});

it('previews without loading an outbox keyring', async () => {
  const result = await preview({ EMAIL_OUTBOX_KEYS: 'invalid-keyring' });
  expect(result.status).toBe(0);
});

async function runStatus(args: readonly string[]) {
  return new Promise<{ status: number; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        'node',
        ['scripts/cli/cli.mjs', 'user:erasure-status', ...args],
        {
          timeout: 20_000,
          env: {
            ...process.env,
            DATABASE_URL: '',
            AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
          },
        },
        (error, stdout, stderr) => {
          resolve({
            status:
              typeof error?.code === 'number'
                ? error.code
                : error === null
                  ? 0
                  : 1,
            stdout,
            stderr,
          });
        },
      );
    },
  );
}

it('dispatches erasure-status to the runtime database preflight', async () => {
  const result = await runStatus(['--user', ACCOUNT_ID, '--target', 'sandbox']);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('operator database URL is required');
});

it.each([
  [['--user', 'alice', '--target', 'sandbox'], 2],
  [['--user', ACCOUNT_ID], 2],
  [['--user', ACCOUNT_ID, '--target', 'sandbox', '--reviewed', 'true'], 2],
  [['--user', ACCOUNT_ID, '--target', 'sandbox', '--dry-run', 'true'], 2],
] as const)(
  'refuses invalid erasure-status arguments %j',
  async (args, status) => {
    const result = await runStatus(args);
    expect(result.status).toBe(status);
    expect(result.stdout).toBe('');
  },
);

it('loads the outbox keyring before starting real erasure', async () => {
  const result = await preview(
    { EMAIL_OUTBOX_KEYS: 'invalid-keyring' },
    undefined,
    false,
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('email-outbox');
  expect(result.stderr).not.toContain('invalid-keyring');
});
