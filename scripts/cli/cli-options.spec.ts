import { execFile, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import {
  CliUsageError,
  booleanOption,
  environmentOption,
  environmentValue,
  organizationTermsOptions,
  quotaOption,
} from './cli-options.cjs';
import {
  COMMAND_OPTIONS,
  CONTROL_PLANE_COMMANDS,
  MUTATING_COMMANDS,
  classifyDatabase,
  effectiveMaintenanceTime,
  formatOperatorTarget,
  isMutatingCommand,
  previewOperatorMutation,
  requireControlPlaneDatabase,
  requireStorageDeployment,
  requireTargetConfirmation,
} from './operator-safety.cjs';

function options(
  entries: Readonly<Record<string, string>> = {},
): Map<string, string> {
  return new Map(Object.entries(entries));
}

interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: '',
  },
): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['scripts/cli/cli.mjs', ...args],
      { cwd: process.cwd(), env },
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

describe('COMMAND_OPTIONS', () => {
  it('reads only the named terms and tells none from zero', () => {
    expect(
      organizationTermsOptions(
        options({
          org: 'org_acme',
          entitlements: 'writing, speaking',
          'rate-limit-rpm': '120',
          'max-concurrent': '8',
          'monthly-quota': 'None',
          'hard-stop': 'false',
        }),
      ),
    ).toEqual({
      entitlements: ['writing', 'speaking'],
      rateLimitRpm: 120,
      maxConcurrent: 8,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
    });
    expect(organizationTermsOptions(options({ 'monthly-quota': '0' }))).toEqual(
      { monthlyRequestQuota: 0 },
    );
  });

  it('declares an allow-list for every routed command', () => {
    const routed = [
      'org:create',
      'key:create',
      'key:revoke',
      'identity:set',
      'identity:release',
      'idempotency:cleanup',
      'quota:reconcile',
      'redis:ttl-audit',
      'org:suspend',
      'org:restore',
      'operation:suspend',
      'operation:resume',
      'org:grant-entitlement',
      'org:set-terms',
      'org:attach-owner',
      'avatar:sweep',
      'avatar:recover',
      'speaking:audio-upload-sweep',
      'registrations:sweep',
      'notifications:sweep',
      'writing:chart-upload-sweep',
      'writing:chart-revoke',
      'writing:practice-dev-pause',
      'writing:practice-dev-resume',
      'usage:prune',
      'usage:report',
      'usage:major-report',
      'billing:statement',
      'billing:adjust',
      'user:disable',
      'user:restore',
      'session:revoke-all-refresh',
      'token:invalidate-all',
      'identity:cache-purge',
      'restore:evidence',
      'email:restore-recover',
      'restore:reapply',
    ];
    for (const command of routed) {
      expect(COMMAND_OPTIONS[command]).toBeDefined();
    }
  });

  it('accepts every option the restore:evidence command consumes', () => {
    // main() rejects an option not declared here before dispatch, so the
    // documented capture/check/apply invocations must all be covered.
    expect(COMMAND_OPTIONS['restore:evidence']).toEqual(
      expect.arrayContaining([
        'actor',
        'capture',
        'check',
        'apply',
        'out',
        'baseline',
        'restore-point',
        'source',
        'dump',
        'scratch-database',
        'scratch-database-url-file',
        'acknowledge-dump-source',
        'dump-source-reason',
        'admission-policy',
        'waiver',
        'waiver-reason',
      ]),
    );
  });

  it('accepts every option the email:restore-recover command consumes', () => {
    expect(COMMAND_OPTIONS['email:restore-recover']).toEqual(
      expect.arrayContaining([
        'actor',
        'apply',
        'discard-missing-key',
        'restore-point',
      ]),
    );
  });

  it('keeps the shared safety pair out of command-specific lists', () => {
    for (const options of Object.values(COMMAND_OPTIONS)) {
      expect(options).not.toContain('target');
      expect(options).not.toContain('dry-run');
    }
  });

  it('names the operator-visibility options every mutating preview reads', () => {
    expect(COMMAND_OPTIONS['org:create']).toContain('monthly-quota');
    expect(COMMAND_OPTIONS['key:create']).toContain('envs');
    expect(COMMAND_OPTIONS['identity:set']).toContain('public-keys-file');
    expect(COMMAND_OPTIONS['operation:suspend']).toContain('environment');
  });
});

// Every Operator command rejects an unknown or case-variant option before
// touching the database (#925): the allow-list lives in operator-safety.cjs,
// enforced once in cli.mjs `main()`, so a mistyped option can never silently
// fall back to a default — e.g. `--env` on key:create issuing a Production
// key the operator meant to scope to Sandbox.
describe('operator CLI unknown options', () => {
  it('starts the end-user erasure sweep with only its target', async () => {
    const result = await runCli([
      'end-user:erase-sweep',
      '--target',
      'production',
    ]);
    expect(result.stderr).not.toContain('Invalid CLI arguments');
    expect(result.stderr).toContain('database');
  }, 30_000);

  it.each([
    ['org:create', '--name', 'Acme', '--entitlement', 'writing'],
    ['org:create', '--name', 'Acme', '--monthly-quotas', '100'],
    [
      'key:create',
      '--org',
      'org_x',
      '--actor',
      'op',
      '--name',
      'k',
      '--env',
      'sandbox',
    ],
    [
      'key:create',
      '--org',
      'org_x',
      '--actor',
      'op',
      '--name',
      'k',
      '--ENVS',
      'sandbox',
    ],
    ['key:revoke', '--key', 'ak_x', '--actor', 'op', '--KEY', 'ak_y'],
    [
      'identity:set',
      '--org',
      'org_x',
      '--issuer',
      'https://issuer.example',
      '--jwks-url',
      'https://jwks.example',
      '--ISSUER',
      'https://other.example',
    ],
    [
      'idempotency:cleanup',
      '--target',
      'sandbox',
      '--dry-run',
      'true',
      '--unused',
      'x',
    ],
    [
      'operation:suspend',
      '--operation',
      'writing.v2.micro-exercises.grade',
      '--environment',
      'both',
      '--actor',
      'ops-alice',
      '--reason',
      'incident',
      '--enviroment',
      'production',
    ],
    [
      'billing:adjust',
      '--id',
      'badj_x',
      '--org',
      'org_x',
      '--month',
      '2026-01',
      '--operation',
      'op_x',
      '--requests',
      '5',
      '--reason',
      'correction',
      '--actor',
      'op',
      '--request-ids',
      'req_1',
      '--reason ',
      'correction',
    ],
    [
      'usage:report',
      '--from',
      '2026-01-01',
      '--to',
      '2026-02-01',
      '--FROM',
      '2026-01-01',
    ],
    ['usage:prune', '--dry-run', 'true', '--target', 'sandbox', '--limt', '5'],
    [
      'avatar:recover',
      '--target',
      'sandbox',
      '--reviewed',
      'true',
      '--reviewe',
      'true',
    ],
    [
      'quota:reconcile',
      '--month',
      '2026-01',
      '--dry-run',
      'true',
      '--moonth',
      '2026-01',
    ],
  ])('rejects %s with an unknown option', async (command, ...args) => {
    const result = await runCli([command, ...args]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Command failed');
  });

  it('rejects an unknown command name', async () => {
    const result = await runCli(['bogus:command']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Command failed');
  });

  it.each([
    ['operation:suspend', '--reason', 'incident response', '--dry-run', 'true'],
    ['operation:suspend', '--reason', 'incident response'],
    ['operation:resume', '--reason', 'provider recovered'],
  ])('accepts %s with its required reason through main()', async (...args) => {
    const result = await runCli([
      ...args,
      '--operation',
      'writing.v2.micro-exercises.grade',
      '--environment',
      'sandbox',
      '--actor',
      'ops-alice',
    ]);
    expect(result.status).not.toBe(2);
    expect(result.stderr).not.toContain('Invalid CLI arguments');
    expect(result.stderr).toContain('operator database URL is required');
  });

  it.each(['operation:suspend', 'operation:resume'])(
    'still refuses %s without --reason through main()',
    async (command) => {
      const result = await runCli([
        command,
        '--operation',
        'writing.v2.micro-exercises.grade',
        '--environment',
        'sandbox',
        '--actor',
        'ops-alice',
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('Invalid CLI arguments');
    },
  );

  it('still rejects an unknown option before any database work', async () => {
    const result = await runCli([
      'org:create',
      '--name',
      'Acme',
      '--entitlements',
      'writing',
      '--unknown',
      'yes',
    ]);
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain('DATABASE_URL');
  });

  it('rejects an unknown restore source instead of reading it as live', async () => {
    const result = await runCli([
      'restore:evidence',
      '--capture',
      '--actor',
      'ops-alice',
      '--source',
      'dmp',
    ]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('rejects two restore modes at once and keeps check as the default', async () => {
    for (const modes of [
      ['--capture', 'true', '--apply', 'true'],
      ['--capture', 'true', '--check', 'true'],
      ['--check', 'true', '--apply', 'true'],
    ]) {
      const result = await runCli([
        'restore:evidence',
        '--actor',
        'ops-alice',
        ...modes,
      ]);
      expect(result.status).toBe(2);
    }
  });

  it('reads the scratch connection only for a dump capture', async () => {
    // A live capture takes the ordinary preflight and never reads the file:
    // with no DATABASE_URL it fails on the missing live URL instead of the
    // scratch one.
    // The scratch reader runs in the TypeScript source, which needs the
    // bun/tsx toolchain on PATH, so the child inherits this process's env.
    const env = { ...process.env, DATABASE_URL: '' };
    const live = await runCli(
      [
        'restore:evidence',
        '--capture',
        'true',
        '--actor',
        'ops-alice',
        '--scratch-database-url-file',
        'does-not-exist',
      ],
      env,
    );
    expect(live.status).not.toBe(0);
    expect(live.stderr).not.toContain('does-not-exist');
    // A dump capture reads it, so a missing file fails closed by name.
    const dump = await runCli(
      [
        'restore:evidence',
        '--capture',
        'true',
        '--source',
        'dump',
        '--actor',
        'ops-alice',
        '--scratch-database',
        'aihub_restore',
        '--scratch-database-url-file',
        'does-not-exist',
      ],
      env,
    );
    expect(dump.status).not.toBe(0);
    expect(dump.stderr).toContain('does-not-exist');
  }, 30_000);
});
describe('quotaOption', () => {
  it('reads an absent quota as unlimited', () => {
    expect(quotaOption(options(), 'monthly-quota')).toBeNull();
  });

  it('reads a ceiling', () => {
    expect(
      quotaOption(options({ 'monthly-quota': '500' }), 'monthly-quota'),
    ).toBe(500);
  });

  // Freezing an organization without revoking its keys.
  it('accepts zero', () => {
    expect(
      quotaOption(options({ 'monthly-quota': '0' }), 'monthly-quota'),
    ).toBe(0);
  });

  it.each([
    ['negative', '-1'],
    ['fractional', '1.5'],
    ['not a number', 'lots'],
    ['blank', '   '],
  ])('rejects a %s quota', (_label, value) => {
    expect(() => quotaOption(options({ q: value }), 'q')).toThrow(
      CliUsageError,
    );
  });
});

describe('booleanOption', () => {
  it('falls back when absent', () => {
    expect(booleanOption(options(), 'hard-stop')).toBe(false);
    expect(booleanOption(options(), 'hard-stop', true)).toBe(true);
  });

  it.each([
    ['true', true],
    ['TRUE', true],
    ['false', false],
  ])('reads %s', (value, expected) => {
    expect(booleanOption(options({ 'hard-stop': value }), 'hard-stop')).toBe(
      expected,
    );
  });

  // A quota that silently stops being enforced because someone wrote `yes` is
  // the failure this rejects.
  it.each([['yes'], ['1'], ['on'], ['']])(
    'rejects %s rather than reading it as a boolean',
    (value) => {
      expect(() =>
        booleanOption(options({ 'hard-stop': value }), 'hard-stop'),
      ).toThrow(CliUsageError);
    },
  );
});

describe('environmentOption', () => {
  // A forgotten flag must never issue a Production key (#435).
  it('requires an explicit environment and lists the valid values', () => {
    expect(() => environmentOption(options(), 'envs')).toThrow(
      '--envs is required and must be one of: development, staging, production, sandbox',
    );
  });

  it.each(['development', 'staging', 'production', 'sandbox'])(
    'accepts %s',
    (environment) => {
      expect(environmentOption(options({ envs: environment }), 'envs')).toBe(
        environment,
      );
    },
  );

  // A new key has exactly one environment, so a list is refused outright.
  it.each([
    'unknown',
    '',
    'production,',
    'production,production',
    'sandbox,production',
    'development,staging',
  ])('rejects %s', (value) => {
    expect(() => environmentOption(options({ envs: value }), 'envs')).toThrow(
      CliUsageError,
    );
  });
});

// The runtime image has dist/ and no src/ (#242).
it('starts the CLI from the shipped files alone', () => {
  const app = mkdtempSync(join(tmpdir(), 'aihub-cli-image-'));
  try {
    for (const file of [
      'cli.mjs',
      'cli-options.cjs',
      'load-cli-runner.cjs',
      'operator-safety.cjs',
      'avatar-sweep-exit-code.cjs',
    ]) {
      cpSync(join('scripts/cli', file), join(app, 'scripts/cli', file));
    }
    const built = join(app, 'dist/common/request-context');
    mkdirSync(built, { recursive: true });
    writeFileSync(
      join(built, 'aihub-environment.js'),
      "exports.AIHUB_ENVIRONMENTS = ['production'];\n",
    );

    const result = spawnSync('node', ['scripts/cli/cli.mjs', 'unknown'], {
      cwd: app,
      encoding: 'utf8',
    });

    expect(result.stderr).toContain('Invalid CLI arguments');
    expect(result.status).toBe(2);
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

describe('environmentValue', () => {
  it('uses the source name when rejecting an invalid runtime value', () => {
    expect(() =>
      environmentValue('invalid', 'AIHUB_RUNTIME_DATABASE_SCOPE'),
    ).toThrow(
      'AIHUB_RUNTIME_DATABASE_SCOPE must be one of: development, staging, production, sandbox',
    );
  });
});

describe('operator CLI safety', () => {
  it('classifies deployments from the database name', () => {
    expect(classifyDatabase('aihub')).toBe('production');
    expect(classifyDatabase('aihub_sandbox')).toBe('sandbox');
    expect(classifyDatabase('aihub_db_lane')).toBe('test');
    expect(classifyDatabase('aihub_benchmark')).toBe('test');
    expect(classifyDatabase('unexpected')).toBe('unknown');
  });

  it('shows the target a mutating command such as idempotency:cleanup will change', () => {
    expect(
      formatOperatorTarget({
        host: 'db.internal',
        port: 5432,
        database: 'aihub',
        deployment: 'production',
      }),
    ).toBe(
      JSON.stringify({
        event: 'operator_cli_target',
        host: 'db.internal',
        port: 5432,
        database: 'aihub',
        deployment: 'production',
      }),
    );
  });

  it('requires an exact confirmation for production and rejects a mismatch', () => {
    expect(() => requireTargetConfirmation('production', undefined)).toThrow(
      'production writes require --target production',
    );
    expect(() => requireTargetConfirmation('production', 'sandbox')).toThrow(
      'database target is production, not sandbox',
    );
    expect(() =>
      requireTargetConfirmation('production', 'production'),
    ).not.toThrow();
    expect(() => requireTargetConfirmation('test', 'production')).toThrow(
      'database target is test, not production',
    );
  });

  it('requires an explicit target on both tiers for restore:evidence writes', () => {
    // The default rule only forces a target for Production; restore writes to
    // both tiers, so Sandbox must name its target too.
    expect(() => requireTargetConfirmation('sandbox', undefined)).not.toThrow();
    expect(() => requireTargetConfirmation('sandbox', undefined, true)).toThrow(
      '--target sandbox is required for this write',
    );
    expect(() =>
      requireTargetConfirmation('sandbox', 'sandbox', true),
    ).not.toThrow();
    expect(() =>
      requireTargetConfirmation('production', 'production', true),
    ).not.toThrow();
  });

  it('refuses control-plane writes against Sandbox and unknown databases', () => {
    expect(() => requireControlPlaneDatabase('sandbox')).toThrow(
      'control-plane commands require the Production control-plane database',
    );
    expect(() => requireControlPlaneDatabase('unknown')).toThrow(
      'control-plane commands require the Production control-plane database',
    );
    expect(() => requireControlPlaneDatabase('production')).not.toThrow();
    expect(() => requireControlPlaneDatabase('test')).not.toThrow();
  });

  it('requires storage deployment to match a production or sandbox database', () => {
    expect(() => requireStorageDeployment('test', 'test')).toThrow(
      'object storage scope test is incompatible with database deployment test',
    );
    expect(() => requireStorageDeployment('test', 'production')).toThrow(
      'incompatible with database deployment test',
    );
    expect(() => requireStorageDeployment('test', 'sandbox')).toThrow(
      'incompatible with database deployment test',
    );
    expect(() => requireStorageDeployment('production', 'sandbox')).toThrow(
      'incompatible with database deployment production',
    );
    expect(() =>
      requireStorageDeployment('production', 'production'),
    ).not.toThrow();
    expect(() => requireStorageDeployment('sandbox', 'sandbox')).not.toThrow();
  });

  it('uses the earlier clock for age-based deletion', () => {
    const processNow = new Date('2026-12-01T00:00:00.000Z');
    const databaseNow = new Date('2026-11-01T00:00:00.000Z');

    expect(effectiveMaintenanceTime(processNow, databaseNow)).toEqual({
      now: databaseNow,
      source: 'database',
    });
  });

  it('previews command intent without exposing credential values', () => {
    expect(
      previewOperatorMutation(
        'key:create',
        new Map([
          ['org', 'org_123'],
          ['name', 'preview key'],
          ['actor', 'ops-alice'],
          ['scopes', 'writing.grade'],
        ]),
      ),
    ).toEqual({
      command: 'key:create',
      action: 'create an API key',
      inputs: {
        org: 'org_123',
        name: 'preview key',
        scopes: 'writing.grade',
        actor: 'ops-alice',
      },
      target: 'org_123',
    });
    expect(
      previewOperatorMutation(
        'billing:adjust',
        new Map([
          ['id', 'badj_123'],
          ['org', 'org_123'],
          ['month', '2026-10'],
          ['operation', 'writing.grade'],
          ['requests', '-12'],
          ['period-from', '2026-10-01T00:00:00.000Z'],
          ['period-to', '2026-11-01T00:00:00.000Z'],
          ['actor', 'ops-alice'],
          ['reason', 'customer correction'],
        ]),
      ),
    ).toEqual({
      command: 'billing:adjust',
      action: 'record a billing adjustment',
      inputs: {
        id: 'badj_123',
        org: 'org_123',
        month: '2026-10',
        operation: 'writing.grade',
        requests: '-12',
        'period-from': '2026-10-01T00:00:00.000Z',
        'period-to': '2026-11-01T00:00:00.000Z',
        actor: 'ops-alice',
        reason_supplied: 'true',
      },
      target: 'badj_123',
    });
    expect(
      previewOperatorMutation(
        'key:create',
        new Map([
          ['org', 'org_123'],
          ['name', 'preview key'],
          ['scopes', 'writing.grade'],
          ['envs', 'sandbox'],
          ['internal', 'false'],
          ['actor', 'ops-alice'],
        ]),
      ).inputs,
    ).toEqual({
      org: 'org_123',
      name: 'preview key',
      scopes: 'writing.grade',
      envs: 'sandbox',
      internal: 'false',
      actor: 'ops-alice',
    });
    expect(
      previewOperatorMutation(
        'writing:chart-revoke',
        new Map([
          [
            'url',
            'https://operator:secret@s3.wispace.app/chart.png?token=secret#fragment',
          ],
        ]),
      ),
    ).toEqual({
      command: 'writing:chart-revoke',
      action: 'revoke a published writing chart',
      inputs: { url: 'https://s3.wispace.app/chart.png' },
      target: 'https://s3.wispace.app/chart.png',
    });
    expect(
      previewOperatorMutation(
        'org:create',
        new Map([
          ['name', 'New org'],
          ['entitlements', 'writing,speaking'],
          ['rate-limit-rpm', '600'],
          ['monthly-quota', '10000'],
          ['hard-stop', 'true'],
        ]),
      ).inputs,
    ).toEqual({
      name: 'New org',
      entitlements: 'writing,speaking',
      'rate-limit-rpm': '600',
      'monthly-quota': '10000',
      'hard-stop': 'true',
    });
    expect(
      previewOperatorMutation(
        'identity:set',
        new Map([
          ['org', 'org_123'],
          ['issuer', 'https://issuer.example/path?token=secret'],
          ['public-keys-file', 'C:\\private\\jwks.json'],
          ['status', 'active'],
        ]),
      ).inputs,
    ).toEqual({
      org: 'org_123',
      issuer: 'https://issuer.example/path',
      status: 'active',
      'key-source': 'inline',
    });
    expect(
      previewOperatorMutation(
        'operation:suspend',
        new Map([
          ['operation', 'writing.v2.micro-exercises.grade'],
          ['environment', 'both'],
          ['actor', 'ops-alice'],
          ['reason', 'provider incident includes private context'],
        ]),
      ),
    ).toEqual({
      command: 'operation:suspend',
      action: 'suspend one model-metered Operation ID',
      inputs: {
        operation: 'writing.v2.micro-exercises.grade',
        environment: 'both',
        actor: 'ops-alice',
        reason_supplied: 'true',
      },
      target: 'writing.v2.micro-exercises.grade',
    });
    expect(
      previewOperatorMutation(
        'billing:adjust',
        new Map([
          ['id', 'badj_123'],
          ['org', 'org_123'],
          ['month', '2026-10'],
          ['operation', 'writing.grade'],
          ['requests', '12'],
          ['request-ids', 'req_a,req_b'],
        ]),
      ).inputs['request-ids'],
    ).toBe('req_a,req_b');
    expect(previewOperatorMutation('idempotency:cleanup', new Map())).toEqual({
      command: 'idempotency:cleanup',
      action: 'delete expired idempotency records',
      inputs: {},
    });
    expect(
      previewOperatorMutation(
        'avatar:recover',
        new Map([['reviewed', 'true']]),
      ),
    ).toEqual({
      command: 'avatar:recover',
      action: 'recover a reviewed Avatar backlog',
      inputs: { reviewed: 'true' },
    });
    expect(() => previewOperatorMutation('key:create', new Map())).toThrow(
      'operator preview requires --org',
    );
  });

  it('keeps the complete current mutation inventory at the safety boundary', () => {
    expect([...MUTATING_COMMANDS].sort()).toEqual(
      [
        'avatar:recover',
        'avatar:sweep',
        'billing:adjust',
        'billing:statement',
        'email:restore-recover',
        'email:undeliverable:remove',
        'email:undeliverable:rekey',
        'end-user:erase',
        'end-user:erase-abandon',
        'end-user:erase-resume',
        'end-user:erase-sweep',
        'idempotency:cleanup',
        'identity:cache-purge',
        'identity:release',
        'identity:set',
        'key:create',
        'key:revoke',
        'mfa:reseal',
        'notifications:sweep',
        'org:attach-owner',
        'org:create',
        'org:grant-entitlement',
        'org:restore',
        'org:set-terms',
        'org:suspend',
        'operation:resume',
        'operation:suspend',
        'quota:reconcile',
        'registrations:sweep',
        'restore:evidence',
        'restore:reapply',
        'session:revoke-all-refresh',
        'speaking:audio-upload-sweep',
        'token:invalidate-all',
        'usage:prune',
        'user:close',
        'user:disable',
        'user:erase',
        'user:resend-verification',
        'user:restore',
        'user:verification-report',
        'writing:chart-revoke',
        'writing:chart-upload-sweep',
        'writing:embed-origin-add',
        'writing:embed-origin-remove',
        'writing:practice-dev-pause',
        'writing:practice-dev-resume',
      ].sort(),
    );
    expect(
      isMutatingCommand('billing:statement', new Map([['close', 'false']])),
    ).toBe(false);
    expect(
      isMutatingCommand('billing:statement', new Map([['close', 'TRUE']])),
    ).toBe(true);
    // --check only reads; --apply is the writing mode of restore:evidence.
    expect(isMutatingCommand('restore:evidence', new Map())).toBe(false);
    expect(
      isMutatingCommand('restore:evidence', new Map([['apply', 'true']])),
    ).toBe(true);
    // email:restore-recover is a dry run unless --apply true is given.
    expect(isMutatingCommand('email:restore-recover', new Map())).toBe(false);
    expect(
      isMutatingCommand('email:restore-recover', new Map([['apply', 'false']])),
    ).toBe(false);
    expect(
      isMutatingCommand('email:restore-recover', new Map([['apply', 'TRUE']])),
    ).toBe(true);
    expect(isMutatingCommand('restore:reapply', new Map())).toBe(false);
    expect(
      isMutatingCommand('restore:reapply', new Map([['apply', 'true']])),
    ).toBe(true);
    expect([...CONTROL_PLANE_COMMANDS]).not.toContain('restore:reapply');
    expect([...CONTROL_PLANE_COMMANDS]).toContain('key:revoke');
    expect([...CONTROL_PLANE_COMMANDS]).toContain('operation:suspend');
    // Only the Production tier starts an erasure; each tier sweeps its own
    // runtime database, so --target names that database (#2259).
    expect([...CONTROL_PLANE_COMMANDS]).toContain('end-user:erase');
    expect([...CONTROL_PLANE_COMMANDS]).not.toContain('end-user:erase-sweep');
  });
});

// Derive required options from main() and the handlers it calls so this check
// cannot drift from the CLI implementation.
describe('required command options', () => {
  it('accepts every requiredOption used by a routed command', () => {
    const source = ts.createSourceFile(
      'cli.mjs',
      readFileSync(
        fileURLToPath(new URL('./cli.mjs', import.meta.url)),
        'utf8',
      ),
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.JS,
    );
    const functions = new Map<string, ts.FunctionDeclaration>();
    const visit = (node: ts.Node, action: (node: ts.Node) => void): void => {
      action(node);
      node.forEachChild((child) => visit(child, action));
    };
    visit(source, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
        functions.set(node.name.text, node);
      }
    });
    const main = functions.get('main');
    if (main?.body === undefined)
      throw new Error('main() not found in cli.mjs');

    const commandNames = (root: ts.Node): Set<string> => {
      const commands = new Set<string>();
      visit(root, (node) => {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
          ts.isIdentifier(node.left) &&
          node.left.text === 'command' &&
          ts.isStringLiteral(node.right)
        )
          commands.add(node.right.text);
      });
      return commands;
    };
    const routes = new Map<string, ts.Node>();
    for (const statement of main.body.statements) {
      if (!ts.isIfStatement(statement)) continue;
      for (const command of commandNames(statement.expression))
        routes.set(command, statement.thenStatement);
    }
    if (routes.size === 0) throw new Error('No command routes found in main()');

    const requiredCalls = new Set<ts.CallExpression>();
    visit(source, (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'requiredOption'
      )
        requiredCalls.add(node);
    });
    const reachedCalls = new Set<ts.CallExpression>();
    const failures: string[] = [];
    for (const [command, route] of routes) {
      const required = new Set<string>();
      let resolved = false;
      const pending = [route];
      const seen = new Set<ts.FunctionDeclaration>();
      while (pending.length > 0) {
        const current = pending.pop();
        if (current === undefined) continue;
        const returns = (node: ts.Statement): boolean => {
          if (ts.isReturnStatement(node)) return true;
          if (ts.isBlock(node)) {
            const last = node.statements.at(-1);
            return last !== undefined && returns(last);
          }
          return (
            ts.isIfStatement(node) &&
            commandNames(node.expression).has(command) &&
            returns(node.thenStatement)
          );
        };
        const inspect = (node: ts.Node): void => {
          if (ts.isBlock(node)) {
            for (const statement of node.statements) {
              inspect(statement);
              if (returns(statement)) return;
            }
            return;
          }
          if (ts.isIfStatement(node)) {
            const guarded = commandNames(node.expression);
            if (guarded.size > 0) {
              const branch = guarded.has(command)
                ? node.thenStatement
                : node.elseStatement;
              if (branch !== undefined) inspect(branch);
              return;
            }
          }
          if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'requiredOption' &&
            node.arguments[1] !== undefined &&
            ts.isStringLiteral(node.arguments[1])
          ) {
            reachedCalls.add(node);
            required.add(node.arguments[1].text);
          }
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
            const handler = functions.get(node.expression.text);
            if (handler?.body !== undefined && !seen.has(handler)) {
              resolved = true;
              seen.add(handler);
              pending.push(handler.body);
            }
          }
          node.forEachChild(inspect);
        };
        inspect(current);
      }
      if (!resolved && required.size === 0) {
        throw new Error(`Could not resolve ${command}`);
      }
      const accepted = COMMAND_OPTIONS[command];
      if (accepted === undefined)
        throw new Error(`No options declared for ${command}`);
      for (const option of required) {
        if (option !== 'target' && !accepted.includes(option)) {
          failures.push(`${command} requires --${option}`);
        }
      }
    }
    const unreached = [...requiredCalls].filter(
      (call) => !reachedCalls.has(call),
    );
    if (unreached.length > 0) {
      throw new Error(
        `${unreached.length} requiredOption call(s) are not reached by a command route`,
      );
    }
    expect(failures).toEqual([]);
  });
});
