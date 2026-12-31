import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import architectureConfig from '../../../.dependency-cruiser.cjs';
import { collectSourceTextFailures } from './check-architecture.mjs';
import cacheHelpers from './dependency-cruiser-cache.cjs';

type DependencyCruiserConfig = typeof architectureConfig;

const rules =
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- narrows the untyped JSON config to the cruiser shape
  architectureConfig.forbidden as DependencyCruiserConfig['forbidden'];
const crossModuleRule = rules.find(
  (rule) => rule.name === 'no-cross-module-internal-import',
);
const cliRule = rules.find(
  (rule) => rule.name === 'no-cli-module-internal-import',
);
const identityAuthRule = rules.find(
  (rule) => rule.name === 'no-identity-auth-internal-import',
);
const businessGatewayRule = rules.find(
  (rule) => rule.name === 'no-business-to-gateway-internal-import',
);
const avatarGatewayRule = rules.find(
  (rule) => rule.name === 'no-avatar-gateway-import',
);
const authBoundaryRule = rules.find(
  (rule) => rule.name === 'no-auth-internal-import-outside-auth',
);
const authCrossFeatureRule = rules.find(
  (rule) => rule.name === 'no-auth-cross-feature-internal-import',
);
const identityCrossFeatureRule = rules.find(
  (rule) => rule.name === 'no-identity-cross-feature-internal-import',
);
const nonModuleRule = rules.find(
  (rule) => rule.name === 'no-non-module-private-import',
);
const cliSpeakingAvatarRule = rules.find(
  (rule) => rule.name === 'no-cli-speaking-avatar-infrastructure-import',
);
const cliBootstrapRule = rules.find(
  (rule) => rule.name === 'no-cli-bootstrap-import',
);
const gatewayIdentityRule = rules.find(
  (rule) => rule.name === 'no-gateway-identity-import',
);

function matches(pattern: string | string[], path: string): boolean {
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  return patterns.some((entry) => new RegExp(entry).test(path));
}

const repoRoot = process.cwd();
/**
 * Runs the source-text rules over fixture files held in memory (#1484). `path`
 * is relative to the repository root; nothing is written to disk and nothing
 * else is read, so one call costs a few milliseconds where a spawned CLI cost
 * seconds. `status` and `output` mirror what the CLI would have answered.
 */
function checkFixtures(fixtures: ReadonlyArray<readonly [string, string]>): {
  status: number;
  output: string;
  failures: string[];
} {
  const sources = new Map(
    fixtures.map(([path, source]) => [join(repoRoot, path), source]),
  );
  const { failures } = collectSourceTextFailures({
    root: repoRoot,
    files: [...sources.keys()],
    readSource: (file) => sources.get(file) ?? '',
  });

  return {
    status: failures.length > 0 ? 1 : 0,
    output: failures
      .map((message) => `Architecture check failed: ${message}\n`)
      .join(''),
    failures,
  };
}

describe('dependency-cruiser cache inputs', () => {
  it('changes the cache directory when a policy or resolver input changes', () => {
    const root = process.cwd();
    const inputs = [
      'dependency-cruiser rules',
      'TypeScript path aliases',
      'package manifest',
      'dependency lockfile',
    ];
    const cacheDirectory = cacheHelpers.dependencyCruiserCacheDirectory(
      root,
      inputs,
    );

    for (const index of inputs.keys()) {
      const changedInputs = [...inputs];
      changedInputs[index] = `${changedInputs[index]} changed`;
      expect(
        cacheHelpers.dependencyCruiserCacheDirectory(root, changedInputs),
      ).not.toBe(cacheDirectory);
    }
  });
});

describe('dependency-cruiser module discovery', () => {
  it('sweeps src/modules once and reads each source file at most once', () => {
    const probe = `
      const fs = require('node:fs');
      const path = require('node:path');
      const modules = path.join(process.cwd(), 'src', 'modules');
      const reads = new Map();
      let enumerations = 0;
      const originalReaddir = fs.readdirSync;
      const originalReadFile = fs.readFileSync;
      fs.readdirSync = function (directory, ...args) {
        if (typeof directory === 'string' && directory.startsWith(modules)) {
          enumerations += 1;
        }
        return originalReaddir.call(this, directory, ...args);
      };
      fs.readFileSync = function (file, ...args) {
        if (typeof file === 'string' && file.startsWith(modules)) {
          reads.set(file, (reads.get(file) ?? 0) + 1);
        }
        return originalReadFile.call(this, file, ...args);
      };
      const config = require(path.join(process.cwd(), '.dependency-cruiser.cjs'));
      const rule = config.forbidden.find(
        (entry) => entry.name === 'no-cross-module-internal-import',
      );
      console.log(JSON.stringify({
        enumerations,
        reads: reads.size,
        maxReads: Math.max(...reads.values()),
        pathNot: rule.to.pathNot,
      }));
    `;
    const result = spawnSync(process.execPath, ['-e', probe], {
      cwd: repoRoot,
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    const counts = JSON.parse(result.stdout.trim()) as {
      enumerations: number;
      maxReads: number;
      pathNot: string[];
    };
    expect(counts.enumerations).toBe(1);
    expect(counts.maxReads).toBeLessThanOrEqual(1);
    expect(counts.pathNot).toEqual(crossModuleRule?.to.pathNot);
  });
});

/**
 * The rule matches any module on the `to` side and exempts the seam through
 * `to.pathNot`. Getting that wrong is silent in both directions: a `pathNot`
 * that stops matching reports nothing at all, and a `pathNot` that keeps
 * matching reports the whole tree. The real-tree test at the bottom is what
 * pins the effect; these cases pin which paths the rule reads as seam.
 */
describe('cross-module import rules', () => {
  it('fails on imports outside the published seams', () => {
    expect(crossModuleRule?.severity).toBe('error');
    expect(cliRule?.severity).toBe('error');
  });

  it('covers every module pair with one rule, skipping the importing module', () => {
    // Not excluded by `pathNot` means in scope for the rule, so a dependency on
    // it is the thing the rule exists to report, from any module.
    expect(
      matches(crossModuleRule?.to.path ?? '', 'src/modules/identity/'),
    ).toBe(true);
    expect(
      matches(crossModuleRule?.to.path ?? '', 'src/modules/writing/'),
    ).toBe(true);

    expect(
      matches(
        crossModuleRule?.to.pathNot ?? [],
        'src/modules/identity/audit/presentation/audit-cursor.ts',
      ),
    ).toBe(false);
  });

  it('excludes the seam from the rule', () => {
    // `pathNot` matching is what exempts a target, so every seam entry has to
    // match it and nothing else may.
    const pathNot = crossModuleRule?.to.pathNot ?? [];

    expect(matches(pathNot, 'src/modules/gateway/gateway.module.ts')).toBe(
      true,
    );
    expect(
      matches(
        pathNot,
        'src/modules/gateway/admission/application/rate-limiter.port.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/gateway/graded-request/application/grading-orchestrator.ts',
      ),
    ).toBe(false);
    expect(
      matches(pathNot, 'src/modules/gateway/public/graded-pipeline.ts'),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/gateway/graded-request/presentation/graded-pipeline-context.ts',
      ),
    ).toBe(false);
  });

  it('treats a file declaring module fastify as shared, read from source', () => {
    const pathNot = crossModuleRule?.to.pathNot ?? [];

    expect(
      matches(
        pathNot,
        'src/modules/identity/shared/presentation/user-identity/authenticated-request.ts',
      ),
    ).toBe(true);
    // Another Identity presentation file remains private.
    expect(
      matches(
        pathNot,
        'src/modules/identity/audit/presentation/audit-cursor.ts',
      ),
    ).toBe(false);
    // #674: an application file no longer counts as a shared seam, even if it
    // declares module 'fastify'.
    expect(
      matches(
        pathNot,
        'src/modules/metering/usage-recording/application/metering-evidence.ts',
      ),
    ).toBe(false);
  });

  it('excludes spec files from the importing side', () => {
    expect(crossModuleRule?.from.pathNot).toBe('[.]spec[.]ts$');
  });
});

/**
 * #1733: two edges carry enough cross-module traffic that the general seam set
 * is wider than they should be, so each is pinned to a narrower one, and one
 * edge (avatar to gateway) is pinned to nothing at all. The unit tests here pin
 * each rule's pattern shape against the real tree's known files; the real-tree
 * block below pins that the rules stay silent while they match nothing.
 */
describe('restricted-edge import rules', () => {
  it('reports the identity-to-auth edge as an error', () => {
    expect(identityAuthRule?.severity).toBe('error');
    expect(
      matches(
        identityAuthRule?.from.path ?? '',
        'src/modules/identity/audit/presentation/audit-cursor.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        identityAuthRule?.to.path ?? '',
        'src/modules/auth/accounts/application/user-account.port.ts',
      ),
    ).toBe(true);
    // Other modules keep the general cross-module rule only.
    expect(
      matches(
        identityAuthRule?.from.path ?? '',
        'src/modules/writing/grading/presentation/writing-grading.controller.ts',
      ),
    ).toBe(false);
  });

  it('narrows the identity-to-auth seams and keeps the rest of auth private', () => {
    const pathNot = identityAuthRule?.to.pathNot ?? [];

    // An application port, as the issue states.
    expect(
      matches(
        pathNot,
        'src/modules/auth/email-delivery/application/ports/email-outbox.port.ts',
      ),
    ).toBe(true);
    // A public/ facade.
    expect(matches(pathNot, 'src/modules/auth/public/local-auth.ts')).toBe(
      true,
    );
    // Identity consumes the guard through the Web Sessions public facade.
    expect(
      matches(pathNot, 'src/modules/auth/web-sessions/public/index.ts'),
    ).toBe(true);
    // The implementation remains private behind that facade.
    expect(
      matches(
        pathNot,
        'src/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard.ts',
      ),
    ).toBe(false);
    // The module composition root, which composes AuthModule into Identity.
    expect(matches(pathNot, 'src/modules/auth/auth.module.ts')).toBe(true);

    // The general rule also treats a file declaring `module 'fastify'` as seam;
    // this edge does not offer that exemption. No auth file declares it today
    // (the one guard that does is seam through Nest exports above), so the
    // narrowing is preventive: it holds when a future auth file declares the
    // shared request primitive.
    expect(
      matches(pathNot, 'src/modules/auth/shared/presentation/auth-request.ts'),
    ).toBe(false);
    // Auth internals stay private to identity.
    expect(
      matches(
        pathNot,
        'src/modules/auth/accounts/infrastructure/postgres-user-account.repository.ts',
      ),
    ).toBe(false);
    expect(
      matches(
        pathNot,
        'src/modules/auth/testing/stubs/user-access-token-verifier.stub.ts',
      ),
    ).toBe(false);
  });

  it('reports writing and speaking imports of gateway as an error, not other modules', () => {
    expect(businessGatewayRule?.severity).toBe('error');
    expect(
      matches(
        businessGatewayRule?.from.path ?? '',
        'src/modules/writing/grading/presentation/writing-grading.controller.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        businessGatewayRule?.from.path ?? '',
        'src/modules/speaking/grading/presentation/speaking-grading.controller.ts',
      ),
    ).toBe(true);
    // Identity owns its own restricted edge; metering's double edge is #1576's.
    expect(
      matches(
        businessGatewayRule?.from.path ?? '',
        'src/modules/identity/audit/presentation/audit-cursor.ts',
      ),
    ).toBe(false);
    expect(
      matches(
        businessGatewayRule?.from.path ?? '',
        'src/modules/metering/quota/application/quota-reconciliation.ts',
      ),
    ).toBe(false);
    expect(
      matches(
        businessGatewayRule?.to.path ?? '',
        'src/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port.ts',
      ),
    ).toBe(true);
  });

  it('narrows the business-to-gateway seams and keeps the rest of gateway private', () => {
    const pathNot = businessGatewayRule?.to.pathNot ?? [];

    expect(
      matches(pathNot, 'src/modules/gateway/public/graded-pipeline.ts'),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port.ts',
      ),
    ).toBe(true);
    // GatewayModule exports RateLimitGuard, so the guard file is seam.
    expect(
      matches(
        pathNot,
        'src/modules/gateway/admission/presentation/rate-limit.guard.ts',
      ),
    ).toBe(true);
    // The composition roots writing.module and speaking.module import.
    expect(matches(pathNot, 'src/modules/gateway/gateway.module.ts')).toBe(
      true,
    );

    // Gateway internals stay private to writing and speaking.
    expect(
      matches(
        pathNot,
        'src/modules/gateway/graded-request/presentation/graded-pipeline-context.ts',
      ),
    ).toBe(false);
    expect(
      matches(
        pathNot,
        'src/modules/gateway/admission/application/sandbox-admission.ts',
      ),
    ).toBe(false);
  });

  it('keeps avatar free of every gateway import', () => {
    expect(avatarGatewayRule?.severity).toBe('error');
    // No pathNot at all: avatar holds no gateway import today and every one of
    // them, seam or not, is a violation.
    expect(avatarGatewayRule?.to.pathNot).toBeUndefined();
    expect(
      matches(
        avatarGatewayRule?.from.path ?? '',
        'src/modules/avatar/presentation/avatar.controller.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        avatarGatewayRule?.to.path ?? '',
        'src/modules/gateway/gateway.module.ts',
      ),
    ).toBe(true);
    // Only the avatar-to-gateway direction; the general rule still covers the
    // rest of the graph.
    expect(
      matches(
        avatarGatewayRule?.from.path ?? '',
        'src/modules/writing/grading/presentation/writing-grading.controller.ts',
      ),
    ).toBe(false);
  });

  it('keeps every gateway source file free of identity imports', () => {
    expect(gatewayIdentityRule?.severity).toBe('error');
    // No `pathNot` on either side: an application port or a shared primitive
    // on the identity side, and a spec file on the gateway side, are still
    // violations because Gateway owns its shapes and its test seam is outside
    // the module tree.
    expect(gatewayIdentityRule?.to.pathNot).toBeUndefined();
    expect(gatewayIdentityRule?.from.pathNot).toBeUndefined();
    expect(
      matches(
        gatewayIdentityRule?.from.path ?? '',
        'src/modules/gateway/graded-request/presentation/graded-pipeline-context.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        gatewayIdentityRule?.to.path ?? '',
        'src/modules/identity/api-keys/application/authentication/api-key-authenticator.port',
      ),
    ).toBe(true);
    expect(
      matches(
        gatewayIdentityRule?.from.path ?? '',
        'src/modules/identity/api-keys/application/authentication/api-key-authenticator.port',
      ),
    ).toBe(false);
  });
});

/**
 * #1703: Auth features may reach each other only through the target feature's
 * public/ facade, an application *.port.ts contract, or auth/shared/;
 * files at the Auth root (composition roots) and the auth/public/ facade sit
 * outside the feature rule, and specs plus testing/ sources are exempt. The
 * same-feature exclusion in the `to` path is dependency-cruiser's $1
 * placeholder, which the fixture cases above exercise end to end; the shape
 * tests pin the rest.
 */
describe('Auth feature import boundary (#1703)', () => {
  it('applies to production feature files except specs, facades, and testing', () => {
    const fromPath = authCrossFeatureRule?.from.path ?? '';
    const fromPathNot = authCrossFeatureRule?.from.pathNot ?? [];

    expect(authCrossFeatureRule?.severity).toBe('error');
    expect(
      matches(fromPath, 'src/modules/auth/mfa/application/auth-mfa.service.ts'),
    ).toBe(true);
    expect(
      matches(fromPath, 'src/modules/auth/shared/application/auth-clock.ts'),
    ).toBe(true);
    expect(
      matches(
        fromPathNot,
        'src/modules/auth/mfa/application/auth-mfa.service.spec.ts',
      ),
    ).toBe(true);
    expect(matches(fromPathNot, 'src/modules/auth/public/mfa-keyring.ts')).toBe(
      true,
    );
    expect(
      matches(
        fromPathNot,
        'src/modules/auth/testing/in-memory/in-memory-auth-mfa.adapter.ts',
      ),
    ).toBe(true);
    expect(matches(fromPath, 'src/modules/auth/auth.module.ts')).toBe(false);
    expect(
      matches(fromPath, 'src/modules/identity/accounts/application/x.ts'),
    ).toBe(false);
  });

  it('allows only the documented seams as cross-feature targets', () => {
    const toPathNot = authCrossFeatureRule?.to.pathNot ?? [];

    expect(
      matches(toPathNot, 'src/modules/auth/web-sessions/public/index.ts'),
    ).toBe(true);
    expect(
      matches(
        toPathNot,
        'src/modules/auth/web-sessions/public/web-sessions.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        toPathNot,
        'src/modules/auth/mfa/application/auth-mfa-repository.port.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        toPathNot,
        'src/modules/auth/web-sessions/application/access-token/user-access-token.port.ts',
      ),
    ).toBe(true);
    expect(
      matches(toPathNot, 'src/modules/auth/shared/application/auth-clock.ts'),
    ).toBe(true);
    expect(matches(toPathNot, 'src/modules/auth/public/http-hooks.ts')).toBe(
      true,
    );
  });

  it('does not exempt another feature private files', () => {
    const toPathNot = authCrossFeatureRule?.to.pathNot ?? [];

    expect(
      matches(toPathNot, 'src/modules/auth/mfa/application/mfa-policy.ts'),
    ).toBe(false);
    expect(
      matches(
        toPathNot,
        'src/modules/auth/mfa/infrastructure/postgres-auth-mfa.repository.ts',
      ),
    ).toBe(false);
    expect(
      matches(toPathNot, 'src/modules/auth/mfa/presentation/mfa.controller.ts'),
    ).toBe(false);
    expect(matches(toPathNot, 'src/modules/auth/mfa/mfa.module.ts')).toBe(
      false,
    );
  });

  it('targets Auth feature files other than the importing feature', () => {
    const toPath = authCrossFeatureRule?.to.path ?? '';

    expect(
      matches(toPath, 'src/modules/auth/mfa/application/mfa-policy.ts'),
    ).toBe(true);
    expect(
      matches(toPath, 'src/modules/identity/accounts/application/x.ts'),
    ).toBe(false);
    expect(matches(toPath, 'src/common/http/request-path.ts')).toBe(false);
  });
});

/**
 * #1528: Identity features may reach each other only through the target
 * feature's public/ facade, an application *.port.ts contract, or
 * identity/shared/; the single Identity composition root, the
 * identity/public/ facade, specs, and testing/ sit outside the feature
 * rule. The same-feature exclusion is dependency-cruiser's $1 placeholder,
 * exercised end to end by the fixture cases above.
 */
describe('Identity feature import boundary (#1528)', () => {
  it('applies to production feature files except specs, facades, and testing', () => {
    const fromPath = identityCrossFeatureRule?.from.path ?? '';
    const fromPathNot = identityCrossFeatureRule?.from.pathNot ?? [];

    expect(identityCrossFeatureRule?.severity).toBe('error');
    expect(
      matches(
        fromPath,
        'src/modules/identity/api-keys/application/organization-api-key-policy.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        fromPath,
        'src/modules/identity/shared/application/auth-clock.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        fromPathNot,
        'src/modules/identity/api-keys/application/organization-api-key-policy.spec.ts',
      ),
    ).toBe(true);
    expect(
      matches(fromPathNot, 'src/modules/identity/public/api-key-guard.ts'),
    ).toBe(true);
    expect(
      matches(
        fromPathNot,
        'src/modules/identity/testing/organization-admission.spec-support.ts',
      ),
    ).toBe(true);
    expect(matches(fromPath, 'src/modules/identity/identity.module.ts')).toBe(
      false,
    );
    expect(matches(fromPath, 'src/modules/auth/mfa/application/x.ts')).toBe(
      false,
    );
  });

  it('allows only the documented seams as cross-feature targets', () => {
    const toPathNot = identityCrossFeatureRule?.to.pathNot ?? [];

    expect(
      matches(toPathNot, 'src/modules/identity/api-keys/public/index.ts'),
    ).toBe(true);
    expect(
      matches(
        toPathNot,
        'src/modules/identity/api-keys/public/api-key-guards.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        toPathNot,
        'src/modules/identity/api-keys/application/authentication/api-key-authenticator.port.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        toPathNot,
        'src/modules/identity/shared/infrastructure/identity-row.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        toPathNot,
        'src/modules/identity/public/organization-audit-event.ts',
      ),
    ).toBe(true);
  });

  it('does not exempt another feature private files', () => {
    const toPathNot = identityCrossFeatureRule?.to.pathNot ?? [];

    expect(
      matches(
        toPathNot,
        'src/modules/identity/membership/application/organization-admission.ts',
      ),
    ).toBe(false);
    expect(
      matches(
        toPathNot,
        'src/modules/identity/audit/infrastructure/postgres-repository.ts',
      ),
    ).toBe(false);
    // ApiKeyGuard is Nest-exported by its module, so it is a seam like the
    // auth rule's exported guards, not a private file.
    expect(
      matches(
        toPathNot,
        'src/modules/identity/api-keys/presentation/guards/api-key.guard.ts',
      ),
    ).toBe(true);
    expect(
      matches(toPathNot, 'src/modules/identity/api-keys/api-keys.module.ts'),
    ).toBe(false);
  });

  it('targets Identity feature files other than the importing feature', () => {
    const toPath = identityCrossFeatureRule?.to.path ?? '';

    expect(
      matches(
        toPath,
        'src/modules/identity/membership/application/organization-admission.ts',
      ),
    ).toBe(true);
    expect(matches(toPath, 'src/modules/auth/mfa/application/x.ts')).toBe(
      false,
    );
    expect(matches(toPath, 'src/common/http/request-path.ts')).toBe(false);
  });
});

describe('CLI never reaches the HTTP bootstrap or a scheduler (#2436)', () => {
  it('reads the rule from the config', () => {
    expect(cliBootstrapRule?.severity).toBe('error');
    expect(
      matches(
        cliBootstrapRule?.from.path ?? '',
        'src/cli/sweeps/usage-prune.ts',
      ),
    ).toBe(true);
    expect(
      matches(cliBootstrapRule?.from.path ?? '', 'src/common/foo.ts'),
    ).toBe(false);
  });

  it('covers the application module, the Nest factory, and every scheduler', () => {
    const toPath = cliBootstrapRule?.to.path ?? [];

    expect(matches(toPath, 'src/app.module.ts')).toBe(true);
    expect(matches(toPath, 'src/main.ts')).toBe(true);
    expect(matches(toPath, 'node_modules/@nestjs/core/nest-factory.js')).toBe(
      true,
    );
    expect(
      matches(
        toPath,
        'src/modules/speaking/grading-jobs/speaking-grading-job-sweep-scheduler.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        toPath,
        'src/modules/metering/usage-recording/usage-recording.scheduler.ts',
      ),
    ).toBe(true);
    expect(
      matches(toPath, 'src/cli/clients/operator/operator-auth-client.ts'),
    ).toBe(false);
  });
});

describe('Speaking and Avatar CLI facade boundary (#1509)', () => {
  it('reads the rule from the config', () => {
    expect(cliSpeakingAvatarRule?.severity).toBe('error');
    expect(
      matches(
        cliSpeakingAvatarRule?.from.path ?? '',
        'src/cli/sweeps/avatar-sweep.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        cliSpeakingAvatarRule?.from.path ?? '',
        'src/cli/sweeps/usage-prune.ts',
      ),
    ).toBe(true);
    expect(
      matches(cliSpeakingAvatarRule?.from.path ?? '', 'src/common/foo.ts'),
    ).toBe(false);
  });

  it('covers only Speaking and Avatar infrastructure targets', () => {
    const toPath = cliSpeakingAvatarRule?.to.path ?? '';

    expect(
      matches(toPath, 'src/modules/avatar/infrastructure/s3-avatar.storage.ts'),
    ).toBe(true);
    expect(
      matches(
        toPath,
        'src/modules/speaking/audio/infrastructure/postgres-speaking-audio-upload.repository.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        toPath,
        'src/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository.ts',
      ),
    ).toBe(true);
    expect(
      matches(toPath, 'src/modules/metering/billing/infrastructure/usage.ts'),
    ).toBe(false);
    expect(matches(toPath, 'src/modules/avatar/public/avatar-sweep.ts')).toBe(
      false,
    );
  });
});

describe('non-module import boundary fixtures (#1827)', () => {
  it('uses public facades, ports, and module composition roots', () => {
    const fromPath = nonModuleRule?.from.path ?? '';
    const pathNot = nonModuleRule?.to.pathNot ?? [];

    expect(nonModuleRule?.severity).toBe('error');
    expect(matches(fromPath, 'src/main.ts')).toBe(true);
    expect(matches(fromPath, 'src/register-request-hooks.ts')).toBe(true);
    expect(matches(fromPath, 'src/app.module.ts')).toBe(true);
    expect(matches(fromPath, 'src/postman/postman-example-scenarios.ts')).toBe(
      true,
    );
    expect(matches(fromPath, 'src/cli/commands/usage-report.ts')).toBe(false);
    expect(matches(fromPath, 'src/modules/auth/auth.module.ts')).toBe(false);
    expect(matches(pathNot, 'src/modules/metering/public/http-hooks.ts')).toBe(
      true,
    );
    expect(
      matches(
        pathNot,
        'src/modules/speaking/audio/application/speaking-audio-upload.port.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/speaking/public/fastify-speaking-multipart.parser.ts',
      ),
    ).toBe(true);
  });
});

describe('external Auth import boundary fixtures', () => {
  it('uses Auth root facades and its declared consumer seams', () => {
    const fromPath = authBoundaryRule?.from.path ?? '';
    const pathNot = authBoundaryRule?.to.pathNot ?? [];

    expect(authBoundaryRule?.severity).toBe('error');
    expect(matches(fromPath, 'src/openapi/openapi.controller.ts')).toBe(true);
    expect(matches(fromPath, 'src/modules/auth/auth.module.ts')).toBe(false);
    expect(
      matches(fromPath, 'src/cli/clients/operator/operator-auth-client.ts'),
    ).toBe(true);
    expect(matches(pathNot, 'src/modules/auth/public/email-outbox.ts')).toBe(
      true,
    );
    expect(
      matches(pathNot, 'src/modules/auth/web-sessions/public/index.ts'),
    ).toBe(false);
    expect(
      matches(
        pathNot,
        'src/modules/auth/email-delivery/application/ports/email-outbox.port.ts',
      ),
    ).toBe(true);
    expect(matches(pathNot, 'src/modules/auth/auth.module.ts')).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard.ts',
      ),
    ).toBe(true);
    expect(
      matches(
        pathNot,
        'src/modules/auth/shared/infrastructure/persistence/auth-prisma.ts',
      ),
    ).toBe(false);
  });
});

/** Source with comments removed, so prose that mentions the variable does not count as a read. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function commonFilesReadingEnvironment(): string[] {
  const commonDirectory = join(__dirname, '..', '..', '..', 'src', 'common');

  return readdirSync(commonDirectory, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.spec.ts'),
    )
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) =>
      /\bprocess\.env\b/.test(withoutComments(readFileSync(file, 'utf8'))),
    )
    .map((file) => relative(commonDirectory, file).split(/[\\/]/).join('/'))
    .sort();
}

/**
 * `.claude/rules/common.md` keeps environment access out of `src/common`;
 * runtime configuration owns reads before Nest starts.
 *
 * This list is the one place that decision is enforced: a new common file that
 * reads `process.env` fails here until it is added to this expectation and to
 * the rule, rather than passing by sitting next to a file that already does.
 * Comparing the whole list also catches the other direction - a boundary
 * adapter that stopped reading anything - which a rule alone would not notice.
 */
describe('common layer environment boundary', () => {
  it('has exactly the boundary adapters that read the environment', () => {
    expect(commonFilesReadingEnvironment()).toEqual([]);
  });
});

/**
 * ADR-0074 gave two modules a reason to name a table the other owns: Identity
 * writes the Email Delivery Request its invitation commits, and Auth reads the
 * invitation to decide whether a claimed request is still actionable. Neither
 * access is an import, so the dependency-cruiser seam cannot see it, and
 * `.claude/rules/testing.md` asks for a guard wherever a new boundary appears.
 *
 * A table listed here is one two modules name. A module that starts naming a
 * table a second module already names fails this until the reason is written
 * down, which is what turns "two modules happen to read the same table" into a
 * decision somebody made. Table names come from the migrations, so an English
 * word in a comment or a CTE name cannot pose as one.
 *
 * A module reaches a table two ways: a SQL statement that names it, and a
 * Prisma model delegate (`transaction.userAccount.create(...)`). The second is
 * resolved to its table through the `@@map` in `schema.prisma`, so moving a
 * statement from SQL to the generated client does not move it out of this guard.
 */
describe('cross-module table access', () => {
  function migrations(): string {
    return join(__dirname, '..', '..', '..', 'prisma', 'migrations');
  }

  function createdTables(): Set<string> {
    const tables = new Set<string>();

    const entries = readdirSync(migrations(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    for (const directory of entries) {
      for (const match of readFileSync(
        join(migrations(), directory, 'migration.sql'),
        'utf8',
      ).matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z_][a-z0-9_]*)/gi)) {
        const table = match[1];
        if (table !== undefined) {
          tables.add(table.toLowerCase());
        }
      }
    }

    return tables;
  }

  /** `userAccount` -> `user_accounts`, read from the schema's `@@map`. */
  function delegateTables(): Map<string, string> {
    const schema = readFileSync(
      join(__dirname, '..', '..', '..', 'prisma', 'schema.prisma'),
      'utf8',
    );
    const delegates = new Map<string, string>();
    for (const [, name, body] of schema.matchAll(
      /^[ \t]*model\s+(\w+)\s*\{([\s\S]*?)^[ \t]*\}/gm,
    )) {
      const table = body?.match(/@@map\("([a-z_][a-z0-9_]*)"\)/)?.[1];
      if (name !== undefined && table !== undefined) {
        delegates.set(`${name.charAt(0).toLowerCase()}${name.slice(1)}`, table);
        delegates.set(name, table);
      }
    }
    return delegates;
  }

  function moduleInfrastructureFiles(directory: string): string[] {
    return readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.spec.ts'),
      )
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => file.includes(`${sep}infrastructure${sep}`));
  }

  function sharedTableAccesses(): string[] {
    const tables = createdTables();
    const delegates = delegateTables();
    const modulesByTable = new Map<string, Set<string>>();
    const record = (table: string, module: string): void => {
      const modules = modulesByTable.get(table) ?? new Set<string>();
      modules.add(module);
      modulesByTable.set(table, modules);
    };

    for (const file of moduleInfrastructureFiles(
      join(__dirname, '..', '..', '..', 'src', 'modules'),
    )) {
      const module = relative(
        join(__dirname, '..', '..', '..', 'src', 'modules'),
        file,
      )
        .split(/[\\/]/)
        .join('/')
        .split('/')[0];
      if (module === undefined) {
        continue;
      }

      const source = readFileSync(file, 'utf8');

      for (const [, delegate] of source.matchAll(
        /\.(\w+)\.(?:find\w+|create\w*|update\w*|upsert|delete\w*|count|aggregate|groupBy)\s*[<(]/g,
      )) {
        const table =
          delegate === undefined ? undefined : delegates.get(delegate);
        if (table !== undefined) {
          record(table, module);
        }
      }

      for (const [, delegate] of source.matchAll(/\.orm\.public\.(\w+)\b/g)) {
        const table =
          delegate === undefined ? undefined : delegates.get(delegate);
        if (table !== undefined) {
          record(table, module);
        }
      }

      for (const [, statement] of source.matchAll(/`([^`]*)`/g)) {
        if (statement === undefined) {
          continue;
        }
        for (const match of statement.matchAll(
          /\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z_][a-z0-9_]*)/gi,
        )) {
          const table = match[1]?.toLowerCase();
          if (table === undefined || !tables.has(table)) {
            continue;
          }
          record(table, module);
        }
      }
    }

    return [...modulesByTable]
      .filter(([, modules]) => modules.size > 1)
      .map(([table, modules]) => `${table}: ${[...modules].sort().join(' + ')}`)
      .sort();
  }

  it('names exactly the tables more than one module reads or writes', () => {
    expect(sharedTableAccesses()).toEqual([
      // Identity resolves the invitation a request was minted for.
      'auth_identities: auth + identity',
      // #510 (ADR-0257): Metering recovers missing usage from evidence
      // stored with completed idempotency results.
      'idempotency_records: idempotency + metering',
      // Metering and Gateway read Organization policy for durable admission.
      // ADR-0222 keeps creator and grant state in the control plane.
      'organizations: gateway + identity + metering + speaking',
      // #510 (ADR-0257): Metering recovers missing usage from evidence
      // stored with Speaking grading jobs.
      'speaking_grading_jobs: metering + speaking',
      // #1950: Speaking's in-flight quota count skips a job the meter charged.
      'usage_records: metering + speaking',
      // Gateway records the active operator account for operation suspension.
      'user_accounts: auth + gateway + identity + writing',
    ]);
  });
});

/**
 * `parseRequestBody` exists so that a `default` in a TypeBox contract means the
 * same thing on every route. Two ways of reaching TypeBox directly break that:
 * `Value.Check` alone drops the defaults, and `Value.Parse` alone converts
 * before it asserts, so a body of the wrong type decodes instead of failing.
 *
 * Pinning the list of files allowed to do it keeps the rule honest in both
 * directions - a route that starts bypassing the helper fails, and a file that
 * stops bypassing it has to be removed from the list rather than sitting there
 * as a rule that no longer describes anything. The rule allows a call per line,
 * so the same list also has to catch a body check added beside an allowed one,
 * which is why the unmarked-call expectation is asserted separately.
 */
describe('request bodies reach their contract through parseRequestBody', () => {
  const PRESENTATION_ALLOWLIST = [
    'modules/auth/shared/presentation/access-token-envelope.ts',
    'modules/identity/organization-identity-configuration/presentation/organization-identity-config.controller.ts',
    'modules/identity/shared/presentation/organization-id.pipe.ts',
  ];

  const srcRoot = join(__dirname, '..', '..', '..', 'src');

  function presentationFiles(): string[] {
    return readdirSync(srcRoot, { recursive: true, withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith('.ts') &&
          !entry.name.endsWith('.spec.ts'),
      )
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => file.includes(`${sep}presentation${sep}`));
  }

  function callsTypeBox(line: string): boolean {
    return /\bValue\.(?:Check|Parse)\s*\(/.test(line);
  }

  // The formatter moves a trailing comment onto its own line, so a marker on
  // the line below a call counts; this mirrors `check-architecture.mjs`.
  function isMarked(lines: string[], index: number): boolean {
    return `${lines[index] ?? ''}\n${lines[index + 1] ?? ''}`.includes(
      'arch-check:',
    );
  }

  function presentationFilesCallingTypeBox(): string[] {
    return presentationFiles()
      .filter((file) => {
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        return lines.some(
          (line, index) => callsTypeBox(line) && isMarked(lines, index),
        );
      })
      .map((file) => relative(srcRoot, file).split(/[\\/]/).join('/'))
      .sort();
  }

  function unmarkedTypeBoxCalls(): string[] {
    return presentationFiles()
      .flatMap((file) => {
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        return lines.flatMap((line, index) =>
          callsTypeBox(line) && !isMarked(lines, index)
            ? [
                `${relative(srcRoot, file).split(/[\\/]/).join('/')}:${index + 1}`,
              ]
            : [],
        );
      })
      .sort();
  }

  it('allows TypeBox only where the reason is written down', () => {
    expect(presentationFilesCallingTypeBox()).toEqual(PRESENTATION_ALLOWLIST);
  });

  it('has no presentation file validating a body without the reason', () => {
    expect(unmarkedTypeBoxCalls()).toEqual([]);
  });

  it('fails a controller that validates a body itself', () => {
    const result = checkFixtures([
      [
        'src/modules/identity/probe/presentation/probe.controller.ts',
        `import { Value } from '@sinclair/typebox/value';\nexport function probe(body: unknown): boolean {\n  return Value.Check({}, body);\n}\n`,
      ],
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      'route a request body through parseRequestBody',
    );
  });
});

describe('every Redis client comes from createRedisClient', () => {
  function runWithProbe(source: string): string {
    return checkFixtures([
      ['src/modules/auth/probe/infrastructure/probe.ts', source],
    ]).output;
  }

  it('fails the hand-built rate limiter shape that #1345 replaced', () => {
    const output = runWithProbe(
      `import Redis from 'ioredis';

export function probe(url: string): Redis {
  const redis = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 1_000,
    commandTimeout: 400,
  });
  redis.on('error', () => undefined);
  return redis;
}
`,
    );

    expect(output).toContain('constructs a Redis client directly');
    expect(output).toContain('createRedisClient');
    expect(output).toContain('probe.ts:4');
  });

  it('accepts the factory call', () => {
    const output = runWithProbe(
      `import { createRedisClient } from '@/common/redis/create-redis-client';

export function probe(url: string) {
  return createRedisClient(url, { commandTimeoutMs: 400, lazyConnect: true });
}
`,
    );

    expect(output).not.toContain('constructs a Redis client directly');
  });

  it('accepts a direct constructor that says why above it', () => {
    const output = runWithProbe(
      `import Redis from 'ioredis';

export function probe(url: string): Redis {
  // arch-check: probe
  const redis = new Redis(url, { lazyConnect: true });
  redis.on('error', () => undefined);
  return redis;
}
`,
    );

    expect(output).not.toContain('constructs a Redis client directly');
  });

  it('follows a renamed import of the same constructor', () => {
    const output = runWithProbe(
      `import { Redis as RedisClient } from 'ioredis';

export function probe(url: string): RedisClient {
  return new RedisClient(url, { lazyConnect: true });
}
`,
    );

    expect(output).toContain('constructs a Redis client directly');
    expect(output).toContain('probe.ts:4');
  });

  it('follows the namespace form of the same constructor', () => {
    const output = runWithProbe(
      `import * as ioredis from 'ioredis';

export function probe(url: string) {
  return new ioredis.Redis(url, { lazyConnect: true });
}
`,
    );

    expect(output).toContain('constructs a Redis client directly');
  });

  it('does not accept a marker with no reason', () => {
    const output = runWithProbe(
      `import Redis from 'ioredis';

export function probe(url: string): Redis {
  // arch-check:
  const redis = new Redis(url, { lazyConnect: true });
  redis.on('error', () => undefined);
  return redis;
}
`,
    );

    expect(output).toContain('constructs a Redis client directly');
  });

  it('ignores a type-only import of the same name', () => {
    const output = runWithProbe(
      `import type Redis from 'ioredis';

export function probe(make: () => Redis): Redis {
  return make();
}
`,
    );

    expect(output).not.toContain('constructs a Redis client directly');
  });
});

describe('isRecord has one declaration', () => {
  it('fails a file that declares its own', () => {
    const result = checkFixtures([
      [
        'src/modules/identity/probe/infrastructure/probe.ts',
        `function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
export const probe = isRecord({});
`,
      ],
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("import it from '@/common/is-record'");
  });
});

describe('the request-id pattern has one declaration', () => {
  function runWithContract(source: string): string {
    return checkFixtures([['src/contracts/probe/probe.ts', source]]).output;
  }

  it('fails a contract that restates the pattern', () => {
    const output = runWithContract(
      `export const probe = { pattern: '^req_[0-9A-HJKMNP-TV-Z]{26}$' };\n`,
    );

    expect(output).toContain('restates the request-id pattern');
  });

  it('accepts a restated pattern that says why', () => {
    const output = runWithContract(
      `// arch-check: probe\nexport const probe = { pattern: '^req_[0-9A-HJKMNP-TV-Z]{26}$' };\n`,
    );

    expect(output).not.toContain('restates the request-id pattern');
  });
});

describe('a session is stored only with the second-factor check', () => {
  it('fails a file that continues a session without it', () => {
    const result = checkFixtures([
      [
        'src/modules/auth/probe/infrastructure/probe.ts',
        `import { admitSessionContinuation } from '@/modules/auth/shared/infrastructure/auth-mfa-session.guard';\nexport const admission = admitSessionContinuation('usr_1');\n`,
      ],
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      'only the Refresh Token rotation may continue a session',
    );
  });
});

describe('query parameters reach parseRequestQuery at the controller boundary', () => {
  function withControllerFixture(
    source: string,
    assertion: (result: ReturnType<typeof checkFixtures>) => void,
  ): void {
    assertion(
      checkFixtures([
        ['src/modules/identity/probe/presentation/probe.controller.ts', source],
      ]),
    );
  }

  it('fails a controller that reads request.query outside the helper', () => {
    withControllerFixture(
      `export class ProbeController {\n  list(request: { query: unknown }) {\n    return request.query;\n  }\n}\n`,
      (result) => {
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('parseRequestQuery');
      },
    );
  });

  it('fails a controller that reads a named @Query parameter', () => {
    withControllerFixture(
      `export class ProbeController {\n  list(@Query('part') part: unknown) {\n    return part;\n  }\n}\n`,
      (result) => {
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('parseRequestQuery');
      },
    );
  });

  it('allows whole-query validation and an explicit per-access reason', () => {
    withControllerFixture(
      `export class ProbeController {\n  list(request: { query: unknown }) {\n    return parseRequestQuery(schema, request.query);\n  }\n\n  injected(@Query() query: unknown) {\n    return parseRequestQuery(schema, query);\n  }\n\n  named(@Query('part') part: unknown) { // arch-check: upstream validates this single field\n    return part;\n  }\n}\n`,
      (result) => {
        expect(result.status).toBe(0);
      },
    );
  });
});

describe('the generated Prisma client stays inside infrastructure', () => {
  const importClient = (typeAnnotation: string) =>
    `import ${typeAnnotation} from '@prisma-client/client';\n\nexport type Probe = PrismaClient;\n`;

  it('fails an application file that imports the generated client', () => {
    const { status, output } = checkFixtures([
      [
        'src/modules/identity/probe/application/probe.use-case.ts',
        importClient('{ PrismaClient }'),
      ],
    ]);

    expect(status).not.toBe(0);
    expect(output).toContain('only infrastructure may');
  });

  it('fails an application file of the persistence module itself', () => {
    const { status, output } = checkFixtures([
      [
        'src/modules/persistence/probe/application/probe.port.ts',
        importClient('type { PrismaClient }'),
      ],
    ]);

    expect(status).not.toBe(0);
    expect(output).toContain('only infrastructure may');
  });

  it('fails a dynamic import of the generated client outside infrastructure', () => {
    const { status, output } = checkFixtures([
      [
        'src/modules/identity/probe/application/probe.use-case.ts',
        `export async function probe(): Promise<unknown> {\n  return import('@prisma-client/client');\n}\n`,
      ],
    ]);

    expect(status).not.toBe(0);
    expect(output).toContain('only infrastructure may');
  });

  it('accepts the same import inside infrastructure', () => {
    const { status, output } = checkFixtures([
      [
        'src/modules/identity/probe/infrastructure/probe.repository.ts',
        importClient('{ PrismaClient }'),
      ],
    ]);

    expect(output).not.toContain('only infrastructure may');
    expect(status).toBe(0);
  });
});

describe('the Kysely evaluation stays inside infrastructure', () => {
  it('fails an application file that imports Kysely', () => {
    const { status, output } = checkFixtures([
      [
        'src/modules/metering/probe/application/probe.use-case.ts',
        `import { Kysely } from 'kysely';\n\nexport type Probe = Kysely<unknown>;\n`,
      ],
    ]);

    expect(status).not.toBe(0);
    expect(output).toContain('imports Kysely outside infrastructure');
  });

  it('fails an application file that imports generated Kysely types', () => {
    const { status, output } = checkFixtures([
      [
        'src/modules/metering/probe/application/probe.port.ts',
        `import type { DB } from '@kysely-types/types';\n\nexport type Probe = DB;\n`,
      ],
    ]);

    expect(status).not.toBe(0);
    expect(output).toContain('imports Kysely outside infrastructure');
  });
});

describe('source-text architecture rules fail arch-check', () => {
  /**
   * `fixtureDirectory` is relative to the repository root. The files live only
   * in memory (#1484), under a fixture folder so that a layer segment such as
   * `infrastructure` still decides which rules apply to them.
   */
  function runWithFixtures(
    fixtures: Array<{ layer: string; name: string; source: string }>,
    fixtureDirectory = 'src/modules/identity',
  ): { status: number | null; output: string } {
    const { status, output } = checkFixtures(
      fixtures.map(({ layer, name, source }) => [
        join(fixtureDirectory, '.tmp-source-text-fixture', layer, name),
        source,
      ]),
    );

    return { status, output };
  }

  function rawSqlProbe(source: string): {
    status: number | null;
    output: string;
  } {
    return runWithFixtures([
      { layer: 'infrastructure', name: 'raw-sql.repository.ts', source },
    ]);
  }

  it('rejects awaited real timers in specs unless the reason is inline', () => {
    const result = checkFixtures([
      [
        'test/real-timer.spec.ts',
        [
          'const delay = setTimeout;',
          'it("waits", async () => {',
          '  function sleep() { return new Promise((resolve) => delay(resolve, 5)); }',
          '  const wait = new Promise((resolve) => setTimeout(resolve, 5));',
          '  await wait;',
          '  const sleepWait = sleep();',
          '  await sleepWait;',
          '  const race = Promise.race([new Promise((resolve) => setTimeout(resolve, 5))]);',
          '  await race;',
          '  await new Promise((resolve) => setTimeout(resolve, 10));',
          '  await new Promise((resolve) => setTimeout(resolve, 20)); // real-timer-ok: process shutdown needs a real event loop',
          '  expect(true).toBe(true);',
          '  await Promise.race([Promise.resolve(), new Promise((resolve) => setTimeout(resolve, 30))]);',
          '});',
          'it("does not exempt waits before fake timers", async () => {',
          '  await new Promise((resolve) => setTimeout(resolve, 1));',
          '  jest.useFakeTimers();',
          '});',
          'it("allows waits after fake timers", async () => {',
          '  jest.useFakeTimers();',
          '  await new Promise((resolve) => setTimeout(resolve, 1));',
          '});',
          'it("does not exempt waits for an uncalled fake timer helper", async () => {',
          '  function setupFakeTimers() { jest.useFakeTimers(); }',
          '  await new Promise((resolve) => setTimeout(resolve, 1));',
          '});',
          'it("checks timer waits inside async helpers", async () => {',
          '  async function sleep() {',
          '    await new Promise((resolve) => setTimeout(resolve, 5));',
          '  }',
          '  const wait = sleep();',
          '  await wait;',
          '});',
          'it("does not exempt nested waits before fake timers", async () => {',
          '  async function wait() { await new Promise((resolve) => setTimeout(resolve, 5)); }',
          '  await wait();',
          '  jest.useFakeTimers();',
          '});',
          '',
        ].join('\n'),
      ],
    ]);

    expect(result.failures).toHaveLength(9);
    expect(result.failures[0]).toContain('test/real-timer.spec.ts:5');
    expect(result.failures[1]).toContain('test/real-timer.spec.ts:7');
    expect(result.failures[2]).toContain('test/real-timer.spec.ts:9');
    expect(result.failures[3]).toContain('test/real-timer.spec.ts:10');
    expect(result.failures[4]).toContain('test/real-timer.spec.ts:13');
    expect(result.failures[5]).toContain('test/real-timer.spec.ts:16');
    expect(result.failures[6]).toContain('test/real-timer.spec.ts:25');
    expect(result.failures[7]).toContain('test/real-timer.spec.ts:29');
    expect(result.failures[8]).toContain('test/real-timer.spec.ts:35');
  });

  it('rejects timer-promises and PostgreSQL sleeps in specs', () => {
    const result = checkFixtures([
      [
        'test/real-timer.spec.ts',
        [
          'import { setTimeout as delay } from "node:timers/promises";',
          'it("waits", async () => {',
          '  await delay(10);',
          '  await db.$queryRaw`SELECT pg_sl' + 'eep(1)`;',
          '});',
          '',
        ].join('\n'),
      ],
    ]);

    expect(result.failures).toHaveLength(2);
    expect(result.failures.join('\n')).toContain('test/real-timer.spec.ts:3');
    expect(result.failures.join('\n')).toContain('test/real-timer.spec.ts:4');
  });

  it.each([
    'client.$queryRawUnsafe(`SELECT * FROM records WHERE id = ${request.id}`);\n',
    "const query = prefix + request.sql;\nclient['$executeRawUnsafe'](query);\n",
  ])('rejects dynamic SQL passed to Prisma unsafe APIs: %s', (source) => {
    const result = rawSqlProbe(source);

    expect(result.output).toContain('passes dynamic SQL to');
    expect(result.status).not.toBe(0);
  });

  it.each([
    'const { $queryRawUnsafe } = client;\n',
    'const run = client.$executeRawUnsafe.bind(client);\n',
    "client['$queryRawUnsafe'].call(client, request.sql);\n",
  ])('rejects an unsafe API used without a direct call: %s', (source) => {
    const result = rawSqlProbe(source);

    expect(result.output).toContain('without calling it');
    expect(result.status).not.toBe(0);
  });

  it('allows a referenced unsafe API that carries an arch-check reason', () => {
    const result = rawSqlProbe(
      [
        '// arch-check: proxy forwards to the guarded wrapper',
        'const run = client.$executeRawUnsafe.bind(client);',
        '',
      ].join('\n'),
    );

    expect(result.output).not.toContain('without calling it');
    expect(result.status).toBe(0);
  });

  it('allows SQL built from an allowlisted fragment builder', () => {
    const result = runWithFixtures([
      {
        layer: 'infrastructure',
        name: 'billable-request-sql.ts',
        source:
          'export function billableRequestSql(alias = ""): string { return alias; }\n',
      },
      {
        layer: 'infrastructure',
        name: 'raw-sql.repository.ts',
        source: [
          "import { billableRequestSql } from './billable-request-sql';",
          'const COUNT_SQL = `SELECT COUNT(*) FROM usage_records u WHERE ${billableRequestSql("u")}`;',
          'export const count = (client: any) => client.$queryRawUnsafe(COUNT_SQL);',
          '',
        ].join('\n'),
      },
    ]);

    expect(result.output).not.toContain('passes dynamic SQL to');
    expect(result.status).toBe(0);
  });

  it.each([
    // same name from a module that is not on the allowlist
    "import { billableRequestSql } from './other-sql';\nconst S = `SELECT 1 WHERE ${billableRequestSql()}`;\nclient.$queryRawUnsafe(S);\n",
    // allowlisted builder fed a request value
    "import { billableRequestSql } from './billable-request-sql';\nclient.$queryRawUnsafe(`SELECT 1 WHERE ${billableRequestSql(request.alias)}`);\n",
    // a sort column taken from the request, not from the allowlist
    "import { billableRequestSql } from './billable-request-sql';\nclient.$queryRawUnsafe(`SELECT 1 ORDER BY ${request.sort}`);\n",
  ])('rejects a fragment that is not allowlisted: %s', (source) => {
    const result = rawSqlProbe(source);

    expect(result.output).toContain('passes dynamic SQL to');
    expect(result.status).not.toBe(0);
  });

  it('allows static SQL with bound values', () => {
    const result = rawSqlProbe(
      "client.$queryRawUnsafe('SELECT * FROM records WHERE id = $1', request.id);\n",
    );

    expect(result.output).not.toContain('passes dynamic SQL to');
    expect(result.status).toBe(0);
  });

  it('allows module-level static SQL constants inside functions', () => {
    const result = rawSqlProbe(
      [
        "const INSERT_SQL = 'INSERT INTO records (id) VALUES ($1)';",
        'function insert(client: any, id: string) {',
        '  return client.$queryRawUnsafe(INSERT_SQL, id);',
        '}',
        '',
      ].join('\n'),
    );

    expect(result.output).not.toContain('passes dynamic SQL to');
    expect(result.status).toBe(0);
  });

  it('requires an explicit arch-check reason for dynamic SQL wrappers', () => {
    const result = rawSqlProbe(
      [
        'function execute(client: any, sql: string) {',
        '  // arch-check: wrapper accepts reviewed SQL and bound values only',
        '  client.$executeRawUnsafe(sql);',
        '}',
        '',
      ].join('\n'),
    );

    expect(result.output).not.toContain('passes dynamic SQL to');
    expect(result.status).toBe(0);
  });

  it('rejects host literals in downstream source files', () => {
    const result = runWithFixtures(
      [
        {
          layer: '.',
          name: 'probe.ts',
          source: "export const endpoint = 'https://api.example.test';\n",
        },
      ],
      'src/downstream',
    );

    expect(result.output).toContain('contains a host literal');
    expect(result.status).not.toBe(0);
  });

  function downstreamProbe(source: string): {
    status: number | null;
    output: string;
  } {
    return runWithFixtures(
      [{ layer: '.', name: 'probe.ts', source }],
      'src/downstream',
    );
  }

  it.each([
    ["import { request } from 'node:https';\nexport const send = request;\n"],
    ["import axios from 'axios';\nexport const send = axios;\n"],
    ['export const send = (path: string) => fetch(path);\n'],
    ["export const http = require('node:http');\n"],
    ["export const load = () => import('undici');\n"],
  ])(
    'rejects network I/O in a downstream adapter: %s',
    (source) => {
      const result = downstreamProbe(source);

      expect(result.output).toContain('network client');
      expect(result.status).not.toBe(0);
    },
    30_000,
  );

  it.each([
    ["import { Client } from 'pg';\nexport const db = Client;\n"],
    ["import Redis from 'ioredis';\nexport const cache = Redis;\n"],
    [
      "import { S3Client } from '@aws-sdk/client-s3';\nexport const store = S3Client;\n",
    ],
    [
      "import { readFileSync } from 'node:fs';\nexport const read = readFileSync;\n",
    ],
    [
      "import type { PrismaClient } from '@prisma-client/client';\nexport type Db = PrismaClient;\n",
    ],
    [
      "import { PERSISTENCE } from '@/modules/persistence/public/tokens';\nexport const token = PERSISTENCE;\n",
    ],
    [
      "import { repository } from '@/modules/identity/membership/infrastructure/repository';\nexport const reader = repository;\n",
    ],
  ])(
    'rejects persistence or storage in a downstream adapter: %s',
    (source) => {
      const result = downstreamProbe(source);

      expect(result.output).toContain('persistence or storage');
      expect(result.status).not.toBe(0);
    },
    30_000,
  );

  it.each([
    ['export const mode = process.env.NODE_ENV;\n'],
    ["export const mode = process['env'].NODE_ENV;\n"],
    ['const { env } = process;\nexport const mode = env.NODE_ENV;\n'],
    ['export const mode = import.meta.env.NODE_ENV;\n'],
    [
      "import { ConfigService } from '@nestjs/config';\nexport const c = ConfigService;\n",
    ],
    [
      "import { appConfig } from '@/config/runtime-configuration';\nexport const c = appConfig;\n",
    ],
  ])(
    'rejects environment access in a downstream adapter: %s',
    (source) => {
      const result = downstreamProbe(source);

      expect(result.output).toContain('the environment');
      expect(result.status).not.toBe(0);
    },
    30_000,
  );

  it.each([
    ['export const note = (message: string) => console.log(message);\n'],
    ['export const note = (error: unknown) => console.error(error);\n'],
    [
      "import { Logger } from '@nestjs/common';\nexport const log = new Logger('x');\n",
    ],
    ["import pino from 'pino';\nexport const log = pino();\n"],
    ['export const note = (text: string) => process.stdout.write(text);\n'],
  ])(
    'rejects direct logging in a downstream adapter: %s',
    (source) => {
      const result = downstreamProbe(source);

      expect(result.output).toContain('logging');
      expect(result.status).not.toBe(0);
    },
    30_000,
  );

  it('accepts a pure mapper that only imports contracts and maps data', () => {
    const result = downstreamProbe(
      [
        "import { createHash } from 'node:crypto';",
        "import { Buffer } from 'node:buffer';",
        "import { isRecord } from '@/common/is-record';",
        "import { contractViolation } from '../contract-violation';",
        'export function map(value: unknown): string {',
        '  if (!isRecord(value)) throw contractViolation();',
        "  return createHash('sha256').update(Buffer.from(JSON.stringify(value))).digest('hex');",
        '}',
        '',
      ].join('\n'),
    );

    expect(result.output).not.toContain('pure mapper');
  }, 60_000);

  it('rejects process, PostgreSQL pool, and Vault access outside their boundaries', () => {
    const result = runWithFixtures([
      {
        layer: 'infrastructure',
        name: 'environment.ts',
        source: 'export const environment = process.env.NODE_ENV;\n',
      },
      {
        layer: 'infrastructure',
        name: 'pool.ts',
        source: "import { Pool } from 'pg';\nexport const pool = new Pool();\n",
      },
      {
        layer: 'infrastructure',
        name: 'vault.ts',
        source: "export const provider = 'vault';\n",
      },
    ]);

    expect(result.output).toContain('outside the configuration boundary');
    expect(result.output).toContain('constructs a PostgreSQL pool directly');
    expect(result.output).toContain('Vault-specific infrastructure');
    expect(result.status).not.toBe(0);
  });

  it('keeps package-manager child processes rejected outside the #225 benchmark', () => {
    const packageManager = ['p', 'npm'].join('');
    const result = runWithFixtures(
      [
        {
          layer: 'ops',
          name: 'probe.mjs',
          source: `spawn('${packageManager}', ['dev']);\n`,
        },
      ],
      'scripts',
    );

    expect(result.output).toContain('spawns pnpm');
    expect(result.status).not.toBe(0);
  });

  it('allows environment reads and Vault references in their boundary folders', () => {
    const configuration = runWithFixtures(
      [
        {
          layer: '.',
          name: 'probe.ts',
          source: 'export const environment = process.env.NODE_ENV;\n',
        },
      ],
      'src/config',
    );
    const secrets = runWithFixtures(
      [
        {
          layer: '.',
          name: 'probe.ts',
          source: "export const provider = 'vault';\n",
        },
      ],
      'src/modules/secrets/infrastructure',
    );

    expect(configuration.status).toBe(0);
    expect(secrets.status).toBe(0);
  });

  it("fails when an application file declares module 'fastify'", () => {
    const result = runWithFixtures([
      {
        layer: 'application',
        name: 'probe.ts',
        source: "declare module 'fastify' {}\n",
      },
    ]);

    expect(result.output).toContain("declares module 'fastify'");
    expect(result.status).not.toBe(0);
  }, 30_000);

  it('fails when infrastructure casts an application-declared type', () => {
    const result = runWithFixtures([
      {
        layer: 'application',
        name: 'probe.port.ts',
        source: 'export type ProbeApplicationType = {};\n',
      },
      {
        layer: 'infrastructure',
        name: 'probe.adapter.ts',
        source: 'const probe = {} as unknown as ProbeApplicationType;\n',
      },
    ]);

    expect(result.output).toContain('casts an application-declared type');
    expect(result.status).not.toBe(0);
  }, 30_000);
});

describe('Nest module import cycles (#1576)', () => {
  const moduleFile = (owner: string, imported: string): string =>
    `import { ${imported}Module } from '@/modules/${imported}/${imported}.module';\nimport { ${owner}Module } from './${owner}.module';\nexport class ${owner}Module {}\n`;
  const cycleFixture = (owner: string, imported: string): [string, string] => [
    `src/modules/${owner}/${owner}.module.ts`,
    moduleFile(owner, imported),
  ];

  it('fails on a direct cycle between two modules, naming both', () => {
    const result = checkFixtures([
      cycleFixture('gateway', 'metering'),
      cycleFixture('metering', 'gateway'),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Nest module import cycle');
    expect(result.output).toContain('gateway -> metering -> gateway');
  });

  it('fails on a cycle through a third module, naming every module in it', () => {
    const result = checkFixtures([
      cycleFixture('identity', 'gateway'),
      cycleFixture('gateway', 'metering'),
      cycleFixture('metering', 'identity'),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      'identity -> gateway -> metering -> identity',
    );
  });

  it('stays silent on an acyclic module import graph', () => {
    const result = checkFixtures([
      cycleFixture('gateway', 'metering'),
      cycleFixture('identity', 'gateway'),
    ]);

    expect(result.status).toBe(0);
    expect(result.output).not.toContain('Nest module import cycle');
  });

  it('fails on a cycle reached through a public/ re-export of a module', () => {
    const result = checkFixtures([
      [
        'src/modules/writing/writing.module.ts',
        `import { DispatchAttemptModule } from '@/modules/metering/public/dispatch-attempts';\nexport class WritingModule {}\n`,
      ],
      [
        'src/modules/metering/public/dispatch-attempts.ts',
        `export { DispatchAttemptModule } from '@/modules/metering/dispatch-attempt.module';\n`,
      ],
      [
        'src/modules/metering/dispatch-attempt.module.ts',
        `export class DispatchAttemptModule {}\n`,
      ],
      cycleFixture('metering', 'writing'),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Nest module import cycle');
    expect(result.output).toContain('writing -> metering -> writing');
  });

  it('ignores import type edges', () => {
    const result = checkFixtures([
      [
        'src/modules/gateway/gateway.module.ts',
        `import type { MeteringModule } from '@/modules/metering/metering.module';\nexport class GatewayModule {}\n`,
      ],
      cycleFixture('metering', 'gateway'),
    ]);

    expect(result.status).toBe(0);
    expect(result.output).not.toContain('Nest module import cycle');
  });

  it('detects a relative ../other/x.module import across owners', () => {
    const result = checkFixtures([
      [
        'src/modules/gateway/sub/gateway-sub.module.ts',
        `import { MeteringModule } from '../../metering/metering.module';\nexport class GatewaySubModule {}\n`,
      ],
      cycleFixture('metering', 'gateway'),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Nest module import cycle');
    expect(result.output).toContain('gateway');
    expect(result.output).toContain('metering');
  });

  it('ignores a module importing its own module', () => {
    const result = checkFixtures([
      [
        'src/modules/gateway/gateway.module.ts',
        `import { GatewayModule } from './gateway.module';\nexport class GatewayModule {}\n`,
      ],
    ]);

    expect(result.status).toBe(0);
    expect(result.output).not.toContain('Nest module import cycle');
  });
});

describe('module directory runtime import cycles (#2034)', () => {
  const identity = (source: string): [string, string] => [
    'src/modules/identity/user-assertions/presentation/controller.ts',
    source,
  ];
  const gateway = (source: string): [string, string] => [
    'src/modules/gateway/admission/presentation/rate-limit.ts',
    source,
  ];

  it('fails on a two-directory cycle and names the participating files', () => {
    const result = checkFixtures([
      identity(
        `import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';\n`,
      ),
      gateway(
        `import { isEndUserId } from '@/modules/identity/public/end-user-id';\n`,
      ),
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Module directory import cycle');
    expect(result.output).toContain('identity -> gateway -> identity');
    expect(result.output).toContain(
      'src/modules/identity/user-assertions/presentation/controller.ts -> src/modules/gateway/admission/presentation/rate-limit.guard',
    );
    expect(result.output).toContain(
      'src/modules/gateway/admission/presentation/rate-limit.ts -> src/modules/identity/public/end-user-id',
    );
  });

  it('detects a cycle through a third module directory', () => {
    const result = checkFixtures([
      identity(
        `import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';\n`,
      ),
      gateway(`import { X } from '@/modules/metering/public/x';\n`),
      [
        'src/modules/metering/public/x.ts',
        `import { Y } from '@/modules/identity/public/y';\n`,
      ],
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain(
      'identity -> gateway -> metering -> identity',
    );
  });

  it('ignores type-only imports and spec files', () => {
    const result = checkFixtures([
      identity(
        `import type { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';\n`,
      ),
      [
        'src/modules/identity/shared/application/types.ts',
        `import { type RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';\nexport type { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';\n`,
      ],
      gateway(
        `import { isEndUserId } from '@/modules/identity/public/end-user-id';\n`,
      ),
      [
        'src/modules/gateway/admission/presentation/rate-limit.spec.ts',
        `import { isEndUserId } from '@/modules/identity/public/end-user-id';\n`,
      ],
    ]);

    expect(result.status).toBe(0);
    expect(result.output).not.toContain('Module directory import cycle');
  });

  it('stays silent on a one-way import', () => {
    const result = checkFixtures([
      identity(
        `import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';\n`,
      ),
    ]);

    expect(result.status).toBe(0);
    expect(result.output).not.toContain('Module directory import cycle');
  });
});

describe('collectSourceTextFailures and the CLI agree (#1484)', () => {
  it('finds no source-text failure in the real tree', () => {
    expect(collectSourceTextFailures({ root: repoRoot })).toEqual({
      failures: [],
      stoppedEarly: false,
    });
  });

  it('stops after the first group of rules, as the CLI always did', () => {
    const firstGroup = checkFixtures([
      [
        'src/modules/identity/probe/infrastructure/probe.ts',
        'export const isRecord = (value: unknown) => value !== null;\n',
      ],
    ]);
    const secondGroupOnly = collectSourceTextFailures({
      root: repoRoot,
      files: [join(repoRoot, 'src/modules/identity/probe/application/p.ts')],
      readSource: () => "declare module 'fastify' {}\n",
    });

    expect(firstGroup.failures).toHaveLength(1);
    expect(secondGroupOnly.failures).toHaveLength(1);
    expect(secondGroupOnly.stoppedEarly).toBe(false);
    expect(
      collectSourceTextFailures({
        root: repoRoot,
        files: [
          join(repoRoot, 'src/modules/identity/probe/infrastructure/p.ts'),
        ],
        readSource: () => 'export const isRecord = () => true;\n',
      }).stoppedEarly,
    ).toBe(true);
  });
});

describe('request-serving persistence opens transactions through the Organization seam (#785)', () => {
  function checkRepository(
    source: string,
    path = 'src/modules/identity/api-keys/infrastructure/postgres-fixture.repository.ts',
  ): {
    status: number | null;
    output: string;
  } {
    return checkFixtures([[path, source]]);
  }

  it('rejects a repository that opens a direct transaction', () => {
    const result = checkRepository(
      [
        'export class FixtureRepository {',
        '  async run(client: { transaction: (cb: () => Promise<void>) => Promise<void> }) {',
        '    await client.transaction(async () => {});',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('use organizationTransaction');
  });

  it('rejects a direct transaction in a module outside Identity', () => {
    const result = checkRepository(
      'export const run = (client: { transaction: (cb: () => void) => void }) => client.transaction(() => {});',
      'src/modules/speaking/grading-jobs/infrastructure/postgres-fixture.repository.ts',
    );
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('use organizationTransaction');
  });

  it('keeps a named cross-Organization repository off the seam', () => {
    const result = checkRepository(
      'export const run = (client: { transaction: (cb: () => void) => void }) => client.transaction(() => {});',
      'src/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-retention.repository.ts',
    );
    expect(result.output).not.toContain('use organizationTransaction');
  });

  it('accepts a repository that routes through the seam', () => {
    const result = checkRepository(
      [
        'import { identityTransaction } from "@/modules/identity/shared/infrastructure/postgres/postgres-identity.client";',
        'export class FixtureRepository {',
        '  async run(client: unknown, organizationId: string) {',
        '    return identityTransaction(client as never, organizationId, async () => 1);',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(result.status).toBe(0);
  });
});

describe('Identity repositories do not run statements on their own client (#785)', () => {
  const REJECTED = 'runs a statement on its own client outside a transaction';
  const path =
    'src/modules/identity/invitations/infrastructure/postgres-fixture.repository.ts';

  function checkRepository(
    body: string,
    repositoryPath = path,
  ): { status: number | null; output: string } {
    return checkFixtures([
      [
        repositoryPath,
        [
          'export class FixtureRepository {',
          '  constructor(private readonly client: unknown) {}',
          '  async run(organizationId: string) {',
          body,
          '  }',
          '}',
        ].join('\n'),
      ],
    ]);
  }

  it.each([
    ['identityRows', '    return identityRows(this.client, "SELECT 1", []);'],
    ['a raw query', '    return this.client.$queryRawUnsafe("SELECT 1");'],
    ['a model delegate write', '    return this.client.apiKey.updateMany({});'],
  ])('rejects %s on this.client', (_name, body) => {
    const result = checkRepository(body);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(REJECTED);
  });

  it.each([
    [
      'identityRows',
      '    const db = this.client;\n    return identityRows(db, "SELECT 1", []);',
    ],
    [
      'a raw query',
      '    const db = this.client;\n    return db.$queryRawUnsafe("SELECT 1");',
    ],
    [
      'a chained alias',
      '    const db = this.client;\n    const copy = db;\n    return copy.apiKey.updateMany({});',
    ],
  ])('rejects %s on a local alias of this.client', (_name, body) => {
    const result = checkRepository(body);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(REJECTED);
  });

  it('accepts a statement on the transaction the seam hands over', () => {
    const result = checkRepository(
      '    return identityTransaction(this.client, organizationId, (transaction) => identityRows(transaction, "SELECT 1", []));',
    );
    expect(result.output).not.toContain(REJECTED);
  });

  it('accepts a seam call made through a local alias', () => {
    const result = checkRepository(
      '    const db = this.client;\n    return identityTransaction(db, organizationId, (transaction) => identityRows(transaction, "SELECT 1", []));',
    );
    expect(result.output).not.toContain(REJECTED);
  });

  it('keeps a named pre-tenant repository off the seam', () => {
    const result = checkRepository(
      '    return identityRows(this.client, "SELECT 1", []);',
      'src/modules/identity/api-keys/infrastructure/postgres-api-key.repository.ts',
    );
    expect(result.output).not.toContain(REJECTED);
  });
});

describe('presentation does not import appConfig (#1827)', () => {
  const REJECTED = 'imports appConfig in presentation';

  it('rejects a guard importing the global config', () => {
    const result = checkFixtures([
      [
        'src/modules/identity/api-keys/presentation/probe.guard.ts',
        "import { appConfig } from '@/config/runtime-configuration';\nexport const token = appConfig.KEY;",
      ],
    ]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(REJECTED);
  });

  it('accepts a guard importing the Secrets port', () => {
    const result = checkFixtures([
      [
        'src/modules/identity/api-keys/presentation/probe.guard.ts',
        "import { RUNTIME_PRESENTATION_CONFIGURATION } from '@/modules/secrets/application/runtime-connection-configuration.port';\nexport const token = RUNTIME_PRESENTATION_CONFIGURATION;",
      ],
    ]);
    expect(result.output).not.toContain(REJECTED);
  });
});

describe('production code cannot replace the runtime configuration (#1623)', () => {
  const PRODUCTION = 'src/modules/identity/probe/application/probe.ts';
  const REASON =
    'replaceRuntimeConfiguration replaces the process-wide validated snapshot and is for test composition roots only (#1623)';

  it('rejects a named import of replaceRuntimeConfiguration', () => {
    const result = checkFixtures([
      [
        PRODUCTION,
        "import { replaceRuntimeConfiguration } from '@/config/runtime-configuration';\nexport const install = replaceRuntimeConfiguration;\n",
      ],
    ]);

    expect(result.status).toBe(1);
    expect(result.output).toContain('imports replaceRuntimeConfiguration');
    expect(result.output).toContain(`${PRODUCTION}:1`);
    expect(result.output).toContain(REASON);
  });

  it('rejects a direct call of replaceRuntimeConfiguration', () => {
    const result = checkFixtures([
      [
        PRODUCTION,
        'export const install = () => replaceRuntimeConfiguration({});\n',
      ],
    ]);

    expect(result.status).toBe(1);
    expect(result.output).toContain('calls replaceRuntimeConfiguration');
    expect(result.output).toContain(`${PRODUCTION}:1`);
  });

  it.each([
    [
      'an aliased import',
      "import { replaceRuntimeConfiguration as install } from '@/config/runtime-configuration';\nexport const run = () => install({});\n",
      'imports replaceRuntimeConfiguration',
    ],
    [
      'a namespace import',
      "import * as configuration from '@/config/runtime-configuration';\nexport const run = () => configuration.replaceRuntimeConfiguration({});\n",
      'imports the runtime configuration module as a namespace',
    ],
    [
      'an import-equals require',
      "import configuration = require('@/config/runtime-configuration');\nexport const install = configuration.replaceRuntimeConfiguration;\n",
      'imports the runtime configuration module as a whole',
    ],
    [
      'a named re-export',
      "export { replaceRuntimeConfiguration } from '@/config/runtime-configuration';\n",
      're-exports replaceRuntimeConfiguration',
    ],
    [
      'a star re-export',
      "export * from '@/config/runtime-configuration';\n",
      're-exports the runtime configuration module with export *',
    ],
    [
      'a namespace re-export',
      "export * as configuration from '@/config/runtime-configuration';\n",
      're-exports the runtime configuration module as a namespace',
    ],
    [
      'a dynamic import',
      "export const load = () => import('@/config/runtime-configuration');\n",
      'loads the runtime configuration module dynamically',
    ],
  ])('rejects %s of the module', (_name, source, message) => {
    const result = checkFixtures([[PRODUCTION, source]]);

    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
    expect(result.output).toContain(`${PRODUCTION}:1`);
  });

  it('accepts a local function with the same name', () => {
    const result = checkFixtures([
      [
        PRODUCTION,
        'function replaceRuntimeConfiguration(): string {\n  return "local";\n}\n\nexport const install = () => replaceRuntimeConfiguration();\n',
      ],
    ]);

    expect(result.status).toBe(0);
  });

  it('accepts a spec and the test helper', () => {
    const result = checkFixtures([
      [
        'test/support/runtime/test-runtime-configuration.ts',
        "import { replaceRuntimeConfiguration } from '@/config/runtime-configuration';\nexport const install = replaceRuntimeConfiguration;\n",
      ],
      [
        'src/modules/identity/probe/application/probe.spec.ts',
        "import { replaceRuntimeConfiguration } from '@/config/runtime-configuration';\nexport const install = replaceRuntimeConfiguration;\n",
      ],
    ]);

    expect(result.status).toBe(0);
  });
});

describe('domain code never imports contracts (#1828)', () => {
  const REJECTED = 'imports a contract from domain';

  it('rejects a domain file importing a contract', () => {
    const result = checkFixtures([
      [
        'src/modules/writing/grading/domain/probe.ts',
        "import type { CriterionId } from '@/contracts/writing/grading';\nexport const id: CriterionId = 'task_response';",
      ],
    ]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(REJECTED);
  });

  it('accepts a domain file importing its own vocabulary', () => {
    const result = checkFixtures([
      [
        'src/modules/writing/grading/domain/probe.ts',
        "import type { CriterionId } from './writing-policy-vocabulary';\nexport const id: CriterionId = 'task_response';",
      ],
    ]);
    expect(result.output).not.toContain(REJECTED);
  });
});
