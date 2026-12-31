import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

const repositoryRoot = process.cwd();
const temporaryRoot = join(repositoryRoot, 'temp');
const squawkCli = join(
  repositoryRoot,
  'node_modules',
  'squawk-cli',
  'js',
  'bin',
  'squawk',
);

function removeTemporaryRootIfCreated(
  directory: string,
  createdByThisRun: boolean,
): void {
  if (!createdByThisRun) return;

  try {
    rmdirSync(directory);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTEMPTY')
    ) {
      return;
    }
    throw error;
  }
}

function runSquawk(migrations: Record<string, string>): {
  status: number | null;
  output: string;
} {
  const temporaryRootExisted = existsSync(temporaryRoot);
  mkdirSync(temporaryRoot, { recursive: true });
  const fixtureDirectory = mkdtempSync(join(temporaryRoot, 'squawk-'));

  try {
    const migrationFiles = Object.entries(migrations).map(([name, sql]) => {
      const migrationFile = join(fixtureDirectory, name);
      mkdirSync(dirname(migrationFile), { recursive: true });
      writeFileSync(migrationFile, sql);
      return relative(repositoryRoot, migrationFile).split(sep).join('/');
    });
    const result = spawnSync(
      process.execPath,
      [
        squawkCli,
        '--config',
        join(repositoryRoot, '.squawk.toml'),
        ...migrationFiles,
      ],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      },
    );

    if (result.error) throw result.error;
    return {
      status: result.status,
      output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    };
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
    removeTemporaryRootIfCreated(temporaryRoot, !temporaryRootExisted);
  }
}

describe('migration fixture cleanup', () => {
  it('leaves the temporary root when another fixture is still present', () => {
    const temporaryRootExisted = existsSync(temporaryRoot);
    mkdirSync(temporaryRoot, { recursive: true });
    const otherFixture = mkdtempSync(join(temporaryRoot, 'squawk-'));

    try {
      removeTemporaryRootIfCreated(temporaryRoot, !temporaryRootExisted);
      expect(existsSync(otherFixture)).toBe(true);
    } finally {
      rmSync(otherFixture, { recursive: true, force: true });
      removeTemporaryRootIfCreated(temporaryRoot, !temporaryRootExisted);
    }
  });
});

describe('migration directory checks', () => {
  const script = join(
    repositoryRoot,
    'scripts/checks/data/check-migration-directories.mjs',
  );

  function check(
    names: string[],
    sql: 'file' | 'missing' | 'directory' = 'file',
  ) {
    const created = mkdirSync(temporaryRoot, { recursive: true }) !== undefined;
    const root = mkdtempSync(join(temporaryRoot, 'migration-dirs-'));
    try {
      const migrations = join(root, 'prisma/migrations');
      mkdirSync(migrations, { recursive: true });
      writeFileSync(join(migrations, 'migration_lock.toml'), '');
      for (const name of names) {
        const dir = join(migrations, name);
        mkdirSync(dir);
        const path = join(dir, 'migration.sql');
        if (sql === 'file') writeFileSync(path, 'SELECT 1;');
        if (sql === 'directory') mkdirSync(path);
      }
      return spawnSync(process.execPath, [script], {
        cwd: root,
        encoding: 'utf8',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      removeTemporaryRootIfCreated(temporaryRoot, created);
    }
  }

  it('accepts a contiguous sequence and ignores files beside the directories', () => {
    expect(check(['0002_step_2', '0001_start']).status).toBe(0);
  });

  it.each([
    { names: [], error: '0001' },
    { names: ['001_start'], error: 'Invalid migration directory' },
    { names: ['0001_start', '0002_Bad'], error: '0002_Bad' },
    { names: ['0000_zero', '0001_start'], error: '0000' },
    { names: ['0002_second'], error: '0001' },
    { names: ['0001_start', '0003_third'], error: '0002' },
    {
      names: ['0001_start', '0001_other'],
      error: 'Duplicate migration prefix 0001',
    },
  ])('rejects $names', ({ names, error }) => {
    const result = check(names);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
  });

  it.each(['missing', 'directory'] as const)(
    'identifies an invalid migration.sql (%s)',
    (sql) => {
      const result = check(['0001_start'], sql);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'Cannot read prisma/migrations/0001_start/migration.sql',
      );
    },
  );

  it('accepts only the exact historical names for a reused prefix', () => {
    const history = Array.from(
      { length: 62 },
      (_, i) => `${String(i + 1).padStart(4, '0')}_step`,
    );
    history.push(
      '0063_api_key_handling_attribution',
      '0063_speaking_grading_jobs',
    );
    expect(check(history).status).toBe(0);
    const result = check([...history, '0063_new']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('0063_new');
    expect(check(history.slice(0, -1)).status).toBe(1);
    expect(check([...history.slice(0, -1), '0063_replaced']).status).toBe(1);
  });
});

describe('Squawk migration policy', () => {
  it('rejects destructive and write-blocking migration statements in a new migration path', () => {
    const result = runSquawk({
      '0041_future_migration/migration.sql': [
        'ALTER TABLE organizations DROP COLUMN legacy_status;',
        'ALTER TABLE organizations RENAME COLUMN status TO current_status;',
        'ALTER TABLE organizations ADD COLUMN required_name TEXT NOT NULL;',
        "ALTER TABLE organizations ADD CONSTRAINT organizations_status_check CHECK (status IN ('active', 'suspended'));",
      ].join('\n'),
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('ban-drop-column');
    expect(result.output).toContain('renaming-column');
    expect(result.output).toContain('adding-required-field');
    expect(result.output).toContain('constraint-missing-not-valid');
  });

  it('limits a rule-specific ignore to its statement and keeps other findings visible', () => {
    const result = runSquawk({
      '0041_narrow_ignore/migration.sql': [
        '-- squawk-ignore ban-drop-column -- reason: follows the reviewed expand-contract plan; #693',
        'ALTER TABLE organizations DROP COLUMN legacy_status;',
        "ALTER TABLE organizations ADD CONSTRAINT organizations_status_check CHECK (status IN ('active', 'suspended'));",
      ].join('\n'),
    });

    expect(result.status).not.toBe(0);
    expect(result.output).not.toContain('ban-drop-column');
    expect(result.output).toContain('constraint-missing-not-valid');
  });

  it('atomically replaces a CHECK as NOT VALID and validates it in the following migration', () => {
    const result = runSquawk({
      '0041_add_check/migration.sql': [
        '-- squawk-ignore ban-drop-constraint -- reason: atomically replace the value-list CHECK; #693',
        'ALTER TABLE organizations DROP CONSTRAINT organizations_status_check;',
        "ALTER TABLE organizations ADD CONSTRAINT organizations_status_check CHECK (status IN ('active', 'suspended', 'pending')) NOT VALID;",
      ].join('\n'),
      '0042_validate_check/migration.sql':
        'ALTER TABLE organizations VALIDATE CONSTRAINT organizations_status_check;',
    });

    expect(result.status).toBe(0);
    expect(result.output).not.toContain('constraint-missing-not-valid');
  });

  it('requires concurrent creation for an existing table but allows a local new-table exception', () => {
    const result = runSquawk({
      '0041_indexes/migration.sql': [
        'CREATE TABLE new_table (id BIGINT, name TEXT);',
        '-- squawk-ignore require-concurrent-index-creation -- reason: table is created in this migration; #693',
        'CREATE INDEX new_table_name_idx ON new_table (name);',
        'CREATE INDEX organizations_name_idx ON organizations (name);',
      ].join('\n'),
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('organizations_name_idx');
    expect(result.output).not.toContain('new_table_name_idx');
  });

  it('keeps bigint guidance enabled unless one INTEGER statement has a narrow exception', () => {
    const result = runSquawk({
      '0041_integer_exception/migration.sql': [
        '-- squawk-ignore prefer-bigint-over-int -- reason: bounded status code; #693',
        'CREATE TABLE status_codes (value INTEGER);',
        'CREATE TABLE external_accounts (id INTEGER);',
        "ALTER TABLE organizations ADD CONSTRAINT organizations_status_check CHECK (status IN ('active', 'suspended'));",
      ].join('\n'),
    });

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('external_accounts');
    expect(result.output).not.toContain('status_codes');
    expect(result.output).toContain('constraint-missing-not-valid');
  });

  it('keeps only the 40 applied migration files on the explicit exclusion list', () => {
    const config = readFileSync(join(repositoryRoot, '.squawk.toml'), 'utf8');
    const excludedPaths =
      config.match(/^  "prisma\/migrations\/[^"*]+"[,]?$/gm) ?? [];
    const excludedRules = config
      .match(/excluded_rules = \[([\s\S]*?)\]/)?.[1]
      ?.match(/"[^"]+"/g);

    expect(excludedPaths).toHaveLength(40);
    expect(excludedRules).toEqual([
      '"require-lock-timeout"',
      '"require-statement-timeout"',
    ]);
    expect(config).toContain('pg_version = "16"');
    expect(config).toContain('assume_in_transaction = true');
    expect(config).toContain('lock_timeout=30s');
    expect(config).toContain('statement_timeout=300s');
    expect(config).not.toMatch(/prisma\/migrations\/[^"\r\n]*\*/);
    expect(config).not.toContain('0041_future_migration');
  });
});

describe('Sandbox organization foreign-key guard', () => {
  // Only tables written exclusively to the control-plane database (or, for
  // `legal_acceptances`, written on the runtime path only with `organization_id`
  // NULL) may hold a foreign key to `organizations`. Sandbox has no
  // `organizations` rows (ADR-0056, #1975, #2722). CI's `check:prisma-drift`
  // keeps `prisma/schema.prisma` aligned with `prisma/migrations/`.
  const CONTROL_PLANE_TABLES_REFERENCING_ORGANIZATIONS = [
    'api_keys',
    'billing_adjustments',
    'billing_month_closures',
    'legal_acceptances',
    'notification_events',
    'organization_audit_events',
    'organization_identity_configs',
    'organization_invitations',
    'organization_members',
  ];

  function tablesReferencingOrganizations(schema: string): string[] {
    const tables: string[] = [];
    for (const [, modelName, body = ''] of schema.matchAll(
      /^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm,
    )) {
      if (!/^\s*\w+\s+Organization\??\s+@relation\b/m.test(body)) continue;
      const mapped = /@@map\("([^"]+)"\)/.exec(body)?.[1];
      tables.push(mapped ?? modelName ?? '');
    }
    return tables.sort();
  }

  it('detects a model referencing Organization', () => {
    const fixture = [
      'namespace public {',
      '  model SandboxWidget {',
      '    organizationId String       @map("organization_id")',
      '    organization   Organization @relation(fields: [organizationId], references: [id])',
      '    @@map("sandbox_widgets")',
      '  }',
      '  model SandboxOptionalWidget {',
      '    organizationId String?       @map("organization_id")',
      '    organization   Organization? @relation(fields: [organizationId], references: [id])',
      '    @@map("sandbox_optional_widgets")',
      '  }',
      '  model SandboxUnlinkedWidget {',
      '    organizationId String @map("organization_id")',
      '    @@map("sandbox_unlinked_widgets")',
      '  }',
      '}',
    ].join('\n');

    expect(tablesReferencingOrganizations(fixture)).toEqual([
      'sandbox_optional_widgets',
      'sandbox_widgets',
    ]);
  });

  it('restricts foreign keys to organizations to the control-plane allowlist', () => {
    const schema = readFileSync(
      join(repositoryRoot, 'prisma', 'schema.prisma'),
      'utf8',
    );

    expect(tablesReferencingOrganizations(schema)).toEqual(
      CONTROL_PLANE_TABLES_REFERENCING_ORGANIZATIONS,
    );
  });
});
