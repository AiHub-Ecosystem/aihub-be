import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const script = join(
  process.cwd(),
  'scripts',
  'checks',
  'data',
  'check-tenant-global.mjs',
);

function runCheck(cwd: string) {
  return spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
}

function runCheckOnFile(relativePath: string, source: string) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'aihub-tenant-global-'));
  try {
    const filePath = join(fixtureRoot, ...relativePath.split('/'));
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, source);
    return runCheck(fixtureRoot);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

describe('tenant-global check', () => {
  // The failing case builds its own tree: a scratch file inside the real `src/`
  // races the other checks that scan it from parallel Jest workers.
  it('fails when a module declares a top-level tenant/org variable', () => {
    const result = runCheckOnFile(
      'src/modules/leaky/application/leak.ts',
      'let organizationId = "org_1";\nexport const x = 1;\n',
    );

    expect(result.status).not.toBe(0);
    const output = result.stderr + result.stdout;
    expect(output).toMatch(/module-level mutable tenant state/);
    expect(output).toContain('ADR-0109');
    expect(output).toMatch(/reused PostgreSQL connection/);
  });

  it.each([
    ['SET', 'await db.execute("SET aihub.organization_id = \'org_a\'");\n'],
    [
      'SET SESSION',
      'await db.execute("SET SESSION aihub.organization_id = \'org_a\'");\n',
    ],
    [
      'set_config(..., false)',
      "await db.execute(\"SELECT set_config('aihub.organization_id', $1, false)\", ['org_a']);\n",
    ],
    [
      'set_config with a comma in the value',
      "await db.execute(\"SELECT set_config('aihub.organization_id', COALESCE($1, $2), false)\", ['org_a', 'org_b']);\n",
    ],
    [
      'set_config with a boolean cast',
      "await db.execute(\"SELECT set_config('aihub.organization_id', $1, false::boolean)\", ['org_a']);\n",
    ],
  ])('rejects session-scoped tenant setting via %s', (_name, source) => {
    const result = runCheckOnFile(
      'src/modules/leaky/infrastructure/tenant.ts',
      source,
    );

    expect(result.status).not.toBe(0);
    const output = result.stderr + result.stdout;
    expect(output).toMatch(/session-scoped Organization setting/);
    expect(output).toContain('ADR-0109');
    expect(output).toMatch(/reused PostgreSQL connection/);
  });

  it.each([
    [
      'SET LOCAL',
      'await db.execute("SET LOCAL aihub.organization_id = \'org_a\'");\n',
    ],
    [
      'set_config(..., true)',
      "await db.execute(\"SELECT set_config('aihub.organization_id', $1, true)\", ['org_a']);\n",
    ],
    [
      'set_config with a comma in the value',
      "await db.execute(\"SELECT set_config('aihub.organization_id', COALESCE($1, $2), true)\", ['org_a', 'org_b']);\n",
    ],
    [
      'another GUC',
      'await db.execute("SET SESSION idle_in_transaction_session_timeout = \'5s\'");\n',
    ],
  ])(
    'accepts transaction-scoped or non-tenant setting via %s',
    (_name, source) => {
      expect(
        runCheckOnFile('src/modules/leaky/infrastructure/tenant.ts', source)
          .status,
      ).toBe(0);
    },
  );

  it('passes on the real tree', () => {
    expect(runCheck(process.cwd()).status).toBe(0);
  });
});
