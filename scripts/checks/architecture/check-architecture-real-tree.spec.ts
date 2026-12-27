import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import architectureConfig from '../../../.dependency-cruiser.cjs';

type DependencyCruiserConfig = typeof architectureConfig;

interface DependencyCruiserViolation {
  readonly rule: { readonly name: string };
  readonly from: string;
  readonly to: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDependencyCruiserViolations(
  value: unknown,
): DependencyCruiserViolation[] {
  if (!isRecord(value)) {
    throw new Error('dependency-cruiser output has no summary');
  }
  const summary = value['summary'];
  if (!isRecord(summary) || !Array.isArray(summary['violations'])) {
    throw new Error('dependency-cruiser output has no violations list');
  }

  return summary['violations'].map((violation) => {
    if (!isRecord(violation) || !isRecord(violation['rule'])) {
      throw new Error(
        'dependency-cruiser output contains a malformed violation',
      );
    }
    const { name } = violation['rule'];
    const { from, to } = violation;
    if (
      typeof name !== 'string' ||
      typeof from !== 'string' ||
      typeof to !== 'string'
    ) {
      throw new Error(
        'dependency-cruiser output contains a malformed violation',
      );
    }
    return {
      rule: { name },
      from,
      to,
    };
  });
}

const rules =
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- narrows the untyped JSON config to the cruiser shape
  architectureConfig.forbidden as DependencyCruiserConfig['forbidden'];
const crossModuleRule = rules.find(
  (rule) => rule.name === 'no-cross-module-internal-import',
);
const cliRule = rules.find(
  (rule) => rule.name === 'no-cli-module-internal-import',
);

function matches(pattern: string | string[], path: string): boolean {
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  return patterns.some((entry) => new RegExp(entry).test(path));
}

/**
 * The rule's own shape is not enough to know it works: dependency-cruiser is
 * what resolves the group placeholder and evaluates the path. This runs the
 * real check over the real tree and pins the count, so a rule that silently
 * stops matching - or starts matching everything - fails instead of waiting
 * for a human to notice the number changed.
 */
describe('cross-module import rule over the real tree', () => {
  let violations: Array<{ from: string; to: string }>;
  let cliViolations: Array<{ from: string; to: string }>;
  let identityAuthViolations: Array<{ from: string; to: string }>;
  let businessGatewayViolations: Array<{ from: string; to: string }>;
  let avatarGatewayViolations: Array<{ from: string; to: string }>;
  let authBoundaryViolations: Array<{ from: string; to: string }>;
  let authCrossFeatureViolations: Array<{ from: string; to: string }>;
  let identityCrossFeatureViolations: Array<{ from: string; to: string }>;
  let nonModuleViolations: Array<{ from: string; to: string }>;
  let cliSpeakingAvatarViolations: Array<{ from: string; to: string }>;
  let gatewayIdentityViolations: Array<{ from: string; to: string }>;

  beforeAll(() => {
    const result = spawnSync(
      process.execPath,
      [
        join(
          __dirname,
          '..',
          '..',
          '..',
          'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs',
        ),
        '--config',
        '.dependency-cruiser.cjs',
        '--output-type',
        'json',
        'src',
      ],
      {
        cwd: join(__dirname, '..', '..', '..'),
        encoding: 'utf8',
        // The JSON report for this tree is larger than spawnSync's 1 MiB
        // default, and a truncated report fails to parse rather than assert.
        maxBuffer: 64 * 1024 * 1024,
      },
    );

    const parsedReport: unknown = JSON.parse(result.stdout);
    const reportViolations = parseDependencyCruiserViolations(parsedReport);
    /** @param {string} ruleName */
    const violationsFor = (ruleName: string) =>
      reportViolations
        .filter(({ rule }) => rule.name === ruleName)
        .map((violation: { from: string; to: string }) => ({
          from: violation.from,
          to: violation.to,
        }));
    violations = violationsFor('no-cross-module-internal-import');
    cliViolations = violationsFor('no-cli-module-internal-import');
    identityAuthViolations = violationsFor('no-identity-auth-internal-import');
    businessGatewayViolations = violationsFor(
      'no-business-to-gateway-internal-import',
    );
    avatarGatewayViolations = violationsFor('no-avatar-gateway-import');
    authBoundaryViolations = violationsFor(
      'no-auth-internal-import-outside-auth',
    );
    authCrossFeatureViolations = violationsFor(
      'no-auth-cross-feature-internal-import',
    );
    identityCrossFeatureViolations = violationsFor(
      'no-identity-cross-feature-internal-import',
    );
    nonModuleViolations = violationsFor('no-non-module-private-import');
    cliSpeakingAvatarViolations = violationsFor(
      'no-cli-speaking-avatar-infrastructure-import',
    );
    gatewayIdentityViolations = violationsFor('no-gateway-identity-import');
  });

  it('reports no imports of another module internal files', () => {
    expect(violations).toEqual([]);
  });

  it('reports no gateway import of identity, including type-only edges', () => {
    expect(gatewayIdentityViolations).toEqual([]);
  });

  it('reports no guard, interceptor, or decorator left', () => {
    // What remains is pure functions and module-owned constants, which is the
    // coupling this rule exists to name.
    expect(
      violations.filter(
        (edge) =>
          /[.](guard|interceptor|decorator)[.]ts$/.test(edge.to) ||
          /graded-request/.test(edge.to),
      ),
    ).toEqual([]);
  });

  it('exempts a guard because its module exports it, not because of its folder', () => {
    const pathNot = crossModuleRule?.to.pathNot ?? [];

    // ApiKeyGuard is published by IdentityModule.exports, so the file holding
    // it is seam even though it sits under presentation/.
    expect(
      matches(
        pathNot,
        'src/modules/identity/api-keys/presentation/guards/api-key.guard.ts',
      ),
    ).toBe(true);
    // A file in the same folder that its module does not export stays private,
    // which is what keeps the exemption from widening to the whole directory.
    expect(
      matches(
        pathNot,
        'src/modules/identity/api-keys/presentation/guards/sandbox-api-key.guard.ts',
      ),
    ).toBe(false);
  });

  it('exempts a Nest decorator, which composes at import time and not through DI', () => {
    const pathNot = crossModuleRule?.to.pathNot ?? [];

    // RequireOperation is applied by three modules and no module exports it:
    // it returns SetMetadata, so it can never be a DI provider.
    expect(
      matches(
        pathNot,
        'src/modules/identity/shared/presentation/access-control/require-operation.decorator.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/identity/shared/presentation/access-control/graded-request.decorator.ts',
      ),
    ).toBe(true);
    // A file that is neither exported nor a decorator stays private, which is
    // what keeps the exemption from reaching the owning module's own logic.
    expect(
      matches(
        pathNot,
        'src/modules/metering/quota/application/quota-reconciliation.ts',
      ),
    ).toBe(false);
  });

  it('exempts only explicit public facades, not the implementation behind them', () => {
    const pathNot = crossModuleRule?.to.pathNot ?? [];

    expect(
      matches(pathNot, 'src/modules/metering/public/usage-retention.ts'),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/metering/usage-recording/application/retention/usage-retention.ts',
      ),
    ).toBe(false);
  });

  it('reports none of them from a spec file', () => {
    // Spec files reach into other modules' `testing/` folders on purpose, so
    // dropping the from-side exclusion raises this to 43.
    expect(violations.filter((edge) => edge.from.endsWith('.spec.ts'))).toEqual(
      [],
    );
  });

  it('reports no module importing its own files', () => {
    const selfEdges = violations.filter(
      (edge) => edge.from.split('/')[2] === edge.to.split('/')[2],
    );

    expect(selfEdges).toEqual([]);
  });

  /**
   * `src/cli` is the Operator composition root, so binding infrastructure
   * there is deliberate and must stay unreported. Reaching a module's
   * application logic is not, and that is what the second rule names. Both
   * halves are pinned against the real tree because a carve-out that stops
   * matching fails silently in the direction that hides a real coupling.
   */
  it('reports no command binding infrastructure', () => {
    // Constructing the Postgres client and repository is this tree's job, the
    // same job `*.module.ts` does and that rule also exempts.
    expect(
      cliViolations.filter((edge) => edge.to.includes('/infrastructure/')),
    ).toEqual([]);
  });

  it('reports no command reaching a port', () => {
    // 3 edges today, and every command already injects its repository port.
    expect(
      cliViolations.filter((edge) => edge.to.endsWith('.port.ts')),
    ).toEqual([]);
  });

  it('reports no command importing unpublished application logic', () => {
    expect(cliViolations).toEqual([]);
  });

  it('reports none of them from a cli spec file', () => {
    expect(
      cliViolations.filter((edge) => edge.from.endsWith('.spec.ts')),
    ).toEqual([]);
  });

  it('recognizes published module facades for the CLI boundary too', () => {
    const pathNot = cliRule?.to.pathNot ?? [];

    expect(
      matches(pathNot, 'src/modules/metering/public/usage-retention.ts'),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/metering/usage-recording/application/retention/usage-retention.ts',
      ),
    ).toBe(false);
  });

  it('reads the cli rule from the config', () => {
    // The real-tree assertions above would pass if the rule were silently
    // dropped from the config, so its presence is checked directly.
    expect(cliRule?.severity).toBe('error');
    expect(
      matches(cliRule?.from.path ?? '', 'src/cli/sweeps/usage-prune.ts'),
    ).toBe(true);
    expect(matches(cliRule?.from.path ?? '', 'src/common/foo.ts')).toBe(false);
  });

  /**
   * The restricted edges (#1733) run beside the general rule over the same
   * cruise. Each pinned to silence: the tree today crosses identity→auth and
   * writing/speaking→gateway only through the stated seams, and avatar never
   * reaches gateway, so a violation here means a new import arrived outside
   * them.
   */
  it('reports no identity import of auth outside the stated seams', () => {
    expect(identityAuthViolations).toEqual([]);
  });

  it('reports no writing or speaking import of gateway internals', () => {
    expect(businessGatewayViolations).toEqual([]);
  });

  it('reports no avatar import of gateway code', () => {
    expect(avatarGatewayViolations).toEqual([]);
  });
  it('reports no external imports of Auth internals', () => {
    expect(authBoundaryViolations).toEqual([]);
  });

  it('reports no Auth feature import of another feature private file (#1703)', () => {
    expect(authCrossFeatureViolations).toEqual([]);
  });

  it('reports no Identity feature import of another feature private file (#1528)', () => {
    expect(identityCrossFeatureViolations).toEqual([]);
  });

  it('reports no private module imports from non-module trees (#1827)', () => {
    expect(nonModuleViolations).toEqual([]);
  });

  it('reports no CLI import of Speaking or Avatar infrastructure (#1509)', () => {
    expect(cliSpeakingAvatarViolations).toEqual([]);
  });
});
