import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

import architectureConfig from '../../../.dependency-cruiser.cjs';

type DependencyCruiserConfig = typeof architectureConfig;

const rules =
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- narrows the untyped JSON config to the cruiser shape
  architectureConfig.forbidden as DependencyCruiserConfig['forbidden'];
const repoRoot = process.cwd();
const archCheckScript = join(
  repoRoot,
  'scripts',
  'checks',
  'architecture',
  'check-architecture.mjs',
);
let workspace: string | undefined;
let minimalWorkspace: string | undefined;

const workspaceConfigFiles = [
  '.dependency-cruiser.cjs',
  'tsconfig.json',
  'package.json',
  'bun.lock',
];

/**
 * A throwaway copy of the production files `check-architecture.mjs` reads, built
 * once per spec file. It leaves out the specs, `test/` and `scripts/`, so a run
 * here also reports imports of those as unresolvable: assert on the rule and the
 * fixture, never on a clean exit. Every fixture is written here and the script runs with this
 * directory as its root, so a probe file never exists in the real `src/` tree:
 * a killed run cannot leave one behind, and a gate that reads `src/` while this
 * spec runs never sees it (#1636). The copy sits under `temp/` so module
 * resolution still walks up to the repository's `node_modules`.
 */
function workspaceRoot(): string {
  if (workspace !== undefined && workspace !== '') return workspace;

  const temp = join(repoRoot, 'temp');
  mkdirSync(temp, { recursive: true });
  const root = mkdtempSync(join(temp, 'arch-spec-'));
  cpSync(join(repoRoot, 'src'), join(root, 'src'), {
    recursive: true,
    filter: (source) => !source.endsWith('.spec.ts'),
  });
  // `tsconfig.json` maps the generated clients to `dist/generated`.
  const generated = join(repoRoot, 'dist', 'generated');
  if (existsSync(generated)) {
    cpSync(generated, join(root, 'dist', 'generated'), { recursive: true });
  }
  for (const name of workspaceConfigFiles) {
    copyFileSync(join(repoRoot, name), join(root, name));
  }
  // The script scans these roots too.
  for (const name of ['scripts', 'test']) mkdirSync(join(root, name));
  workspace = root;
  return root;
}

/**
 * The smallest root the CLI accepts: its config files and the operation catalog
 * the source-text rules always read. A test about the CLI itself rather than
 * about the real tree runs here in about a second instead of scanning and
 * cruising a copy of the repository. The catalog loses its imports, because
 * their targets are not copied and an unresolvable import fails the cruise.
 */
function minimalWorkspaceRoot(): string {
  if (minimalWorkspace !== undefined) return minimalWorkspace;

  const temp = join(repoRoot, 'temp');
  mkdirSync(temp, { recursive: true });
  const root = mkdtempSync(join(temp, 'arch-spec-minimal-'));
  minimalWorkspace = root;
  for (const name of workspaceConfigFiles) {
    copyFileSync(join(repoRoot, name), join(root, name));
  }
  const catalog = join('src', 'catalog', 'operations');
  for (const directory of [
    catalog,
    join('src', 'modules', 'identity'),
    'scripts',
    'test',
  ]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  for (const name of [
    'operation-catalog.ts',
    'operation-catalog-writing.ts',
    'operation-catalog-speaking.ts',
  ]) {
    const source = readFileSync(join(repoRoot, catalog, name), 'utf8');
    writeFileSync(
      join(root, catalog, name),
      source.replace(/^(?:import|export)\b[^;]*?\bfrom '[^']+';$/gmu, ''),
    );
  }
  return root;
}

function spawnArchCheck(cwd: string = workspaceRoot()) {
  return spawnSync(process.execPath, [archCheckScript], {
    cwd,
    encoding: 'utf8',
  });
}

afterAll(() => {
  for (const root of [workspace, minimalWorkspace]) {
    if (root !== undefined && root !== '')
      rmSync(root, { recursive: true, force: true });
  }
  try {
    // Only an empty `temp/` goes; another run's directory keeps it.
    rmdirSync(join(repoRoot, 'temp'));
  } catch {
    // not empty or already gone
  }
});

describe('dependency-cruiser package exports', () => {
  it('resolves an exports-only dependency and rejects its private subpath', () => {
    const projectRoot = minimalWorkspaceRoot();
    const fixtureRoot = mkdtempSync(
      join(projectRoot, 'src', 'modules', 'identity', '.tmp-exports-'),
    );
    const probe = join(fixtureRoot, 'probe.spec.ts');
    try {
      writeFileSync(
        probe,
        "import { assert } from 'fast-check';\nvoid assert;\n",
      );
      const exported = spawnArchCheck(projectRoot);
      expect(exported.stdout + exported.stderr).not.toContain(
        'not-to-unresolvable',
      );
      expect(exported.status).toBe(0);

      writeFileSync(
        probe,
        "import { assert } from 'fast-check/lib/fast-check.js';\nvoid assert;\n",
      );
      const privateSubpath = spawnArchCheck(projectRoot);
      expect(privateSubpath.status).not.toBe(0);
      expect(privateSubpath.stdout + privateSubpath.stderr).toContain(
        'not-to-unresolvable',
      );
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('dependency-cruiser cache policy', () => {
  it('rechecks imports when the rules file changes', () => {
    const projectRoot = minimalWorkspaceRoot();
    const configPath = join(projectRoot, '.dependency-cruiser.cjs');
    const fixtureRoot = mkdtempSync(
      join(projectRoot, 'src', 'modules', 'identity', '.tmp-policy-cache-'),
    );
    const originalConfig = readFileSync(configPath, 'utf8');
    const changedConfig = originalConfig.replace(
      '  forbidden: [',
      () => `  forbidden: [
    {
      name: 'temporary-policy-cache-check',
      severity: 'error',
      comment: 'temporary policy cache regression fixture',
      from: { path: '^src/modules/identity/[.]tmp-policy-cache-[^/]+/application/probe[.]ts$' },
      to: { path: '^src/modules/identity/[.]tmp-policy-cache-[^/]+/application/local[.]ts$' },
    },`,
    );

    expect(changedConfig).not.toBe(originalConfig);

    try {
      mkdirSync(join(fixtureRoot, 'application'), { recursive: true });
      writeFileSync(
        join(fixtureRoot, 'application', 'local.ts'),
        'export const local = true;\n',
      );
      writeFileSync(
        join(fixtureRoot, 'application', 'probe.ts'),
        "import { local } from './local';\nexport const probe = local;\n",
      );

      expect(spawnArchCheck(projectRoot).status).toBe(0);
      writeFileSync(configPath, changedConfig);
      const result = spawnArchCheck(projectRoot);
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        'temporary-policy-cache-check',
      );
    } finally {
      writeFileSync(configPath, originalConfig);
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * The layer and domain-purity rules belong to dependency-cruiser, which only a
 * run of the whole CLI exercises (about six seconds each). One run covers every
 * case: each fixture sits in its own folder, and a case passes when a reported
 * violation names both its rule and its folder (#1484).
 */
/**
 * The module each fixture folder is created under; every case before #1733
 * predates the field, so it defaults to identity.
 */
type FixtureModule = 'identity' | 'writing' | 'avatar' | 'gateway' | 'auth';

interface DependencyRuleCase {
  readonly name: string;
  readonly folder: string;
  readonly rule: string;
  readonly module: FixtureModule;
  readonly files: Readonly<Record<string, string>>;
}

const dependencyRuleCases: ReadonlyArray<DependencyRuleCase> = [
  ...[
    {
      fromLayer: 'application',
      toLayer: 'infrastructure',
      rule: 'application-no-outer-layers',
    },
    {
      fromLayer: 'presentation',
      toLayer: 'infrastructure',
      rule: 'presentation-no-infrastructure',
    },
    {
      fromLayer: 'infrastructure',
      toLayer: 'presentation',
      rule: 'infrastructure-no-presentation',
    },
  ].map(({ fromLayer, toLayer, rule }) => ({
    name: `an import from ${fromLayer} into ${toLayer}`,
    folder: `.tmp-layer-${fromLayer}-${toLayer}`,
    rule,
    module: 'identity' as const,
    files: {
      [`${fromLayer}/probe.ts`]: `import { dependency } from '../${toLayer}/dependency';\nvoid dependency;\n`,
      [`${toLayer}/dependency.ts`]: 'export const dependency = true;\n',
    },
  })),
  ...[
    ['a node: prefixed built-in', "import { domainToASCII } from 'node:url';"],
    ['an unprefixed built-in', "import { readFileSync } from 'fs';"],
  ].map(([name, importLine], index) => ({
    name: `${name} imported into a domain file`,
    folder: `.tmp-domain-purity-${index}`,
    rule: 'domain-no-runtime-modules',
    module: 'identity' as const,
    files: { 'domain/probe.ts': `${importLine}\nexport const probe = 1;\n` },
  })),
  ...[
    {
      name: 'an identity file importing an auth internal file',
      folder: '.tmp-identity-auth-edge',
      rule: 'no-identity-auth-internal-import',
      module: 'identity',
      files: {
        'application/probe.ts':
          "import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';\nvoid PostgresUserAccountRepository;\n",
      },
    },
    {
      name: 'a writing file importing a gateway internal file',
      folder: '.tmp-writing-gateway-edge',
      rule: 'no-business-to-gateway-internal-import',
      module: 'writing',
      files: {
        'application/probe.ts':
          "import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';\nvoid SandboxAdmission;\n",
      },
    },
    {
      name: 'an avatar file importing a gateway seam file',
      folder: '.tmp-avatar-gateway-edge',
      rule: 'no-avatar-gateway-import',
      module: 'avatar',
      files: {
        'application/probe.ts':
          "import { OPERATION_DISPATCHER } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';\nvoid OPERATION_DISPATCHER;\n",
      },
    },
    {
      name: 'a gateway file importing an identity port with a type-only import',
      folder: '.tmp-gateway-identity-edge',
      rule: 'no-gateway-identity-import',
      module: 'gateway',
      files: {
        'application/probe.ts':
          "import type { AuthenticatedApiKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';\nexport type Probe = AuthenticatedApiKey;\n",
      },
    },
    {
      name: 'a gateway spec importing an identity port',
      folder: '.tmp-gateway-identity-spec-edge',
      rule: 'no-gateway-identity-import',
      module: 'gateway',
      files: {
        'presentation/probe.spec.ts':
          "import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';\nexport type Probe = AuthenticatedRequest;\n",
      },
    },
    {
      // #1819: the layer rules reach spec files; only the cross-module and
      // cross-feature rules keep their spec exclusion.
      name: 'a presentation spec importing an infrastructure file',
      folder: '.tmp-layer-spec-presentation',
      rule: 'presentation-no-infrastructure',
      module: 'identity',
      files: {
        'presentation/probe.spec.ts':
          "import { dependency } from '../infrastructure/dependency';\nvoid dependency;\n",
        'infrastructure/dependency.ts': 'export const dependency = true;\n',
      },
    },
    {
      name: 'an infrastructure spec importing a presentation file',
      folder: '.tmp-layer-spec-infrastructure',
      rule: 'infrastructure-no-presentation',
      module: 'identity',
      files: {
        'infrastructure/probe.spec.ts':
          "import { dependency } from '../presentation/dependency';\nvoid dependency;\n",
        'presentation/dependency.ts': 'export const dependency = true;\n',
      },
    },
    {
      name: 'an auth feature importing another feature private file',
      folder: '.tmp-auth-feature-a',
      rule: 'no-auth-cross-feature-internal-import',
      module: 'auth',
      files: {
        'application/probe.ts': [
          "import { secret } from '@/modules/auth/.tmp-auth-feature-b/application/secret';",
          "import { facade } from '@/modules/auth/.tmp-auth-feature-b/public/facade';",
          "import { portValue } from '@/modules/auth/.tmp-auth-feature-b/application/secret.port';",
          "import { local } from './local';",
          'void secret;',
          'void facade;',
          'void portValue;',
          'void local;',
          '',
        ].join('\n'),
        'application/local.ts': 'export const local = true;\n',
      },
    },
    {
      name: 'an auth feature importing another feature private file (reverse)',
      folder: '.tmp-auth-feature-b',
      rule: 'no-auth-cross-feature-internal-import',
      module: 'auth',
      files: {
        'application/secret.ts': 'export const secret = true;\n',
        'application/secret.port.ts': 'export const portValue = true;\n',
        'public/facade.ts': 'export const facade = true;\n',
        'application/probe.ts':
          "import { local } from '@/modules/auth/.tmp-auth-feature-a/application/local';\nvoid local;\n",
      },
    },
    {
      name: 'an identity feature importing another feature private file',
      folder: '.tmp-identity-feature-a',
      rule: 'no-identity-cross-feature-internal-import',
      module: 'identity',
      files: {
        'application/probe.ts': [
          "import { secret } from '@/modules/identity/.tmp-identity-feature-b/application/secret';",
          "import { facade } from '@/modules/identity/.tmp-identity-feature-b/public/facade';",
          "import { portValue } from '@/modules/identity/.tmp-identity-feature-b/application/secret.port';",
          "import { local } from './local';",
          'void secret;',
          'void facade;',
          'void portValue;',
          'void local;',
          '',
        ].join('\n'),
        'application/local.ts': 'export const local = true;\n',
      },
    },
    {
      name: 'an identity feature importing another feature private file (reverse)',
      folder: '.tmp-identity-feature-b',
      rule: 'no-identity-cross-feature-internal-import',
      module: 'identity',
      files: {
        'application/secret.ts': 'export const secret = true;\n',
        'application/secret.port.ts': 'export const portValue = true;\n',
        'public/facade.ts': 'export const facade = true;\n',
        'application/probe.ts':
          "import { local } from '@/modules/identity/.tmp-identity-feature-a/application/local';\nvoid local;\n",
      },
    },
  ].map(({ name, folder, rule, module, files }) => ({
    name,
    folder,
    rule,
    module: module as FixtureModule,
    files,
  })),
];

/** Probes outside `src/modules`, for the Auth boundary rule. */
const authBoundaryProbes: Readonly<Record<string, readonly string[]>> = {
  'openapi/auth-public-probe.ts': [
    'auth.module',
    'public/email-outbox',
    'email-delivery/application/ports/email-outbox.port',
    'web-sessions/presentation/guards/user-access-jwt.guard',
    'web-sessions/presentation/guards/web-session-client.guard',
  ],
  'openapi/auth-private-probe.ts': ['web-sessions/presentation/refresh-cookie'],
  'cli/auth-cli-public-probe.ts': [
    'auth.module',
    'public/email-outbox',
    'email-delivery/application/ports/email-outbox.port',
    'public/pending-registration-expiry',
    'public/user-account-status',
  ],
  'cli/auth-cli-private-probe.ts': [
    'shared/infrastructure/persistence/postgres-user-account-status.repository',
  ],
};

let dependencyRuleRun: { status: number | null; lines: string[] } | undefined;

function runDependencyRuleCases() {
  if (dependencyRuleRun) return dependencyRuleRun;

  const moduleRoots: Record<FixtureModule, string> = {
    identity: join(workspaceRoot(), 'src', 'modules', 'identity'),
    writing: join(workspaceRoot(), 'src', 'modules', 'writing'),
    avatar: join(workspaceRoot(), 'src', 'modules', 'avatar'),
    gateway: join(workspaceRoot(), 'src', 'modules', 'gateway'),
    auth: join(workspaceRoot(), 'src', 'modules', 'auth'),
  };
  try {
    for (const { folder, files, module } of dependencyRuleCases) {
      for (const [file, source] of Object.entries(files)) {
        const target = join(moduleRoots[module], folder, file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, source);
      }
    }
    for (const [file, targets] of Object.entries(authBoundaryProbes)) {
      writeFileSync(
        join(workspaceRoot(), 'src', file),
        [
          ...targets.map((target) => `import '@/modules/auth/${target}';`),
          'export const probe = true;',
          '',
        ].join('\n'),
      );
    }
    const result = spawnArchCheck();
    dependencyRuleRun = {
      status: result.status,
      lines: `${result.stdout}\n${result.stderr}`.split(/\r?\n/),
    };
  } finally {
    for (const { folder, module } of dependencyRuleCases) {
      rmSync(join(moduleRoots[module], folder), {
        recursive: true,
        force: true,
      });
    }
    for (const file of Object.keys(authBoundaryProbes)) {
      rmSync(join(workspaceRoot(), 'src', file), { force: true });
    }
  }
  return dependencyRuleRun;
}

describe('dependency-cruiser layer and domain purity rules', () => {
  it.each(dependencyRuleCases)(
    'rejects $name',
    ({ folder, rule }) => {
      const run = runDependencyRuleCases();

      expect(run.status).not.toBe(0);
      expect(
        run.lines.some((line) => line.includes(rule) && line.includes(folder)),
      ).toBe(true);
    },
    120_000,
  );

  /**
   * #1703: feature A's probe imports feature B's private file, its public/
   * facade and its application port, plus a same-feature file. Only the
   * private import is reported: exactly one line names B's private file as
   * the target, no line names the facade or port targets, and the only line
   * naming A's local file runs B -> A (the reverse fixture), never A -> A.
   */
  it('flags only the private auth cross-feature import, not seams or same-feature imports', () => {
    const run = runDependencyRuleCases();
    const lines = run.lines.filter((line) =>
      line.includes('no-auth-cross-feature-internal-import'),
    );
    const joined = lines.join('\n');

    expect(joined).toContain('.tmp-auth-feature-b/application/secret.ts');
    expect(joined).not.toContain('secret.port');
    expect(joined).not.toContain('public/facade');
    expect(
      lines.filter((line) => line.includes('application/local.ts')),
    ).toHaveLength(1);
  });

  /**
   * #1528: the same probe shape against Identity features. Only the
   * private import is reported; seams and same-feature imports are not.
   */
  it('flags only the private identity cross-feature import, not seams or same-feature imports', () => {
    const run = runDependencyRuleCases();
    const lines = run.lines.filter((line) =>
      line.includes('no-identity-cross-feature-internal-import'),
    );
    const joined = lines.join('\n');

    expect(joined).toContain('.tmp-identity-feature-b/application/secret.ts');
    expect(joined).not.toContain('secret.port');
    expect(joined).not.toContain('public/facade');
    expect(
      lines.filter((line) => line.includes('application/local.ts')),
    ).toHaveLength(1);
  });

  /**
   * #1819: the two layer rules carry no spec exclusion, so a presentation
   * or infrastructure spec importing across the boundary fails the cruise
   * (the fixture cases above prove it end to end). Cross-module and
   * cross-feature rules keep theirs deliberately.
   */
  it('keeps spec files inside the presentation/infrastructure layer rules', () => {
    for (const ruleName of [
      'presentation-no-infrastructure',
      'infrastructure-no-presentation',
    ]) {
      const rule = rules.find((candidate) => candidate.name === ruleName);
      const pathNot = rule?.from.pathNot ?? [];
      const patterns = Array.isArray(pathNot) ? pathNot : [pathNot];

      expect(patterns.some((pattern) => pattern.includes('spec'))).toBe(false);
    }
  });
});

describe('external Auth import boundary fixtures', () => {
  it('rejects private Auth imports while allowing published seams', () => {
    const lines = runDependencyRuleCases().lines.filter((line) =>
      line.includes('no-auth-internal-import-outside-auth'),
    );
    const linesFrom = (probe: string) =>
      lines.filter((line) => line.includes(`/${probe}.ts `));

    expect(linesFrom('auth-public-probe')).toEqual([]);
    expect(linesFrom('auth-private-probe')).toHaveLength(1);
    expect(linesFrom('auth-private-probe')[0]).toContain(
      '/auth/web-sessions/presentation/refresh-cookie',
    );
    expect(linesFrom('auth-cli-public-probe')).toEqual([]);
    expect(linesFrom('auth-cli-private-probe')).toHaveLength(1);
    expect(linesFrom('auth-cli-private-probe')[0]).toContain(
      '/auth/shared/infrastructure/persistence/postgres-user-account-status.repository',
    );
  }, 120_000);
});

describe('the CLI reports a source-text failure (#1484)', () => {
  it('exits 1 with the message and skips dependency-cruiser on a failure', () => {
    const fixtureRoot = join(
      minimalWorkspaceRoot(),
      'src',
      'modules',
      'identity',
      '.tmp-cli-smoke',
    );
    try {
      mkdirSync(join(fixtureRoot, 'infrastructure'), { recursive: true });
      writeFileSync(
        join(fixtureRoot, 'infrastructure', 'probe.ts'),
        'export const isRecord = () => true;\n',
      );

      const result = spawnArchCheck(minimalWorkspaceRoot());

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Architecture check failed: ');
      expect(result.stderr).toContain('probe.ts:1 declares its own isRecord');
      expect(result.stdout).not.toContain('dependency violations');
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * Declared last, so it sees what every fixture above left behind. It also
 * catches a probe directory from an earlier run that was killed mid-test.
 */
describe('fixture isolation (#1636)', () => {
  it('leaves no fixture directory in the real source tree', () => {
    const leftovers = readdirSync(join(repoRoot, 'src'), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('.tmp-'))
      .map((entry) => relative(repoRoot, join(entry.parentPath, entry.name)));

    expect(leftovers).toEqual([]);
  });
});
