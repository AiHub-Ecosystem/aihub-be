import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEST_RSA_2048_MODULUS } from '@/modules/identity/testing/jwks-key-provider.spec-support';

interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  args: readonly string[],
  targetDatabase?: string,
): Promise<CliResult> {
  const preload = `import { registerHooks } from 'node:module';
registerHooks({
  resolve(name, context, next) {
    return name === 'pg' ? { url: 'fixture:pg', shortCircuit: true } : next(name, context);
  },
  load(url, context, next) {
    if (url !== 'fixture:pg') return next(url, context);
    return { format: 'module', shortCircuit: true, source: \`export class Pool {
      async query(sql) {
        if (!sql.startsWith('SELECT current_database()')) throw new Error('unexpected write');
        return { rows: [{ database: process.env.CLI_TEST_DATABASE, host: '127.0.0.1', port: 5432, database_now: new Date() }] };
      }
      async end() {}
    }\` };
  }
});`;
  return new Promise((resolve) => {
    execFile(
      'node',
      [
        ...(targetDatabase === undefined
          ? []
          : [
              '--import',
              `data:text/javascript,${encodeURIComponent(preload)}`,
            ]),
        'scripts/cli/cli.mjs',
        ...args,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DATABASE_URL:
            targetDatabase === undefined ? '' : 'postgres://unused/fixture',
          CONTROL_PLANE_DATABASE_URL: '',
          AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
          REDIS_URL: '',
          CLI_TEST_DATABASE: targetDatabase ?? '',
        },
      },
      (error, stdout, stderr) => {
        const code = error?.code;
        resolve({
          status: typeof code === 'number' ? code : error === null ? 0 : 1,
          stdout,
          stderr,
        });
      },
    );
  });
}

describe('identity:set onboarding validation', () => {
  const valid = [
    'identity:set',
    '--org',
    'org_acme',
    '--actor',
    'ops',
    '--issuer',
    'https://acme.edu',
    '--jwks-url',
    'https://acme.edu/keys',
  ];

  it.each([
    ['aihub', [], 'production writes require --target production'],
    [
      'aihub',
      ['--target', 'sandbox'],
      'database target is production, not sandbox',
    ],
    ['unknown_database', [], 'database deployment cannot be identified'],
    [
      'aihub_sandbox',
      ['--target', 'sandbox'],
      'control-plane commands require the Production control-plane database',
    ],
  ] as const)(
    'refuses unsafe target %s before running a mutation',
    async (database, tail, message) => {
      const result = await runCli([...valid, ...tail], database);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(message);
    },
  );

  it.each([false, true])(
    'previews without a write or cache connection (disable=%s)',
    async (disableOnly) => {
      const args = disableOnly
        ? [
            'identity:set',
            '--org',
            'org_acme',
            '--actor',
            'ops',
            '--status',
            'disabled',
          ]
        : valid;
      const result = await runCli(
        [
          ...args,
          '--target',
          'production',
          '--dry-run',
          'true',
          '--expect-revision',
          '7',
        ],
        'aihub',
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('operator_cli_preview');
      expect(result.stderr).toContain('"expect-revision":"7"');
      expect(result.stderr).toContain('self-declared via --actor');
    },
  );

  it.each(['0', '-1', '1.5', '"7"', 'abc'])(
    'refuses malformed revision %s before connecting',
    async (revision) => {
      const result = await runCli([...valid, '--expect-revision', revision]);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
    },
  );

  it('rejects an option the command does not define before opening the database', async () => {
    const result = await runCli([
      'identity:set',
      '--org',
      'org_acme',
      '--actor',
      'ops',
      '--issuer',
      'https://acme.edu',
      '--jwks-url',
      'https://acme.edu/.well-known/jwks.json',
      '--public-key-file',
      'jwks.json',
    ]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Command failed');
  });

  it('requires an actor before opening the database', async () => {
    const result = await runCli([
      'identity:set',
      '--org',
      'org_acme',
      '--issuer',
      'https://acme.edu',
      '--jwks-url',
      'https://acme.edu/.well-known/jwks.json',
    ]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Command failed');
  });

  it('rejects a JWKS URL and an inline key file together', async () => {
    const result = await runCli([
      'identity:set',
      '--org',
      'org_acme',
      '--actor',
      'ops',
      '--issuer',
      'https://acme.edu',
      '--jwks-url',
      'https://acme.edu/.well-known/jwks.json',
      '--public-keys-file',
      'missing.json',
    ]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Command failed');
  });

  it('rejects a missing JWKS source before opening the database', async () => {
    const result = await runCli([
      'identity:set',
      '--org',
      'org_acme',
      '--issuer',
      'https://acme.edu',
    ]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Command failed');
  });

  it('rejects private inline key material before opening the database', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aihub-identity-'));
    const file = join(directory, 'private.jwks.json');
    await writeFile(
      file,
      JSON.stringify({
        keys: [
          {
            kty: 'RSA',
            n: TEST_RSA_2048_MODULUS,
            e: 'AQAB',
            d: 'private-exponent',
          },
        ],
      }),
      'utf8',
    );

    try {
      const result = await runCli([
        'identity:set',
        '--org',
        'org_acme',
        '--issuer',
        'https://acme.edu',
        '--public-keys-file',
        file,
      ]);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain('Command failed');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['--jwks-url', 'http://acme.edu/.well-known/jwks.json'],
    ['--allowed-algorithms', 'HS256'],
    ['--max-assertion-ttl-seconds', '0'],
  ])('rejects invalid identity policy option %s', async (option, value) => {
    const result = await runCli([
      'identity:set',
      '--org',
      'org_acme',
      '--issuer',
      'https://acme.edu',
      '--jwks-url',
      'https://acme.edu/.well-known/jwks.json',
      option,
      value,
    ]);

    expect(result.status).toBe(2);
  });

  it('parses a valid remote configuration before requiring the database', async () => {
    const result = await runCli([
      'identity:set',
      '--org',
      'org_acme',
      '--actor',
      'ops',
      '--issuer',
      'https://acme.edu',
      '--jwks-url',
      'https://acme.edu/.well-known/jwks.json',
    ]);

    expect(result.status).toBe(1);
  });
});
