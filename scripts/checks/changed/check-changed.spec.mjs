import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import process from 'node:process';
import { test } from 'node:test';

import {
  acquireUnitLane,
  buildBunTestArgs,
  forkPoint,
  isBroadRun,
  testWorkers,
} from '../../cli/run-bun-test.mjs';
import { BATCHED_GATES, VERIFY_GATES, runBatch } from './check-batch.cjs';
import {
  GATE_COMMANDS,
  gateInvocation,
  isEntryPoint,
  planChangedFiles,
  resolveChangedFiles,
  runCheckChanged,
} from './check-changed.mjs';

const pathCases = [
  {
    path: 'src/modules/example/domain/policy.ts',
    gates: [
      'arch-check',
      'build',
      'check:app-errors',
      'check:build-output',
      'check:data-ownership',
      'check:deprecation',
      'check:doc-drift',
      'check:domain-globals',
      'check:duplication',
      'check:file-size',
      'check:folder-entries',
      'check:imports',
      'check:imports:dist',
      'check:log-redaction',
      'check:tenant-global',
      'check:tmp-scratch',
      'knip',
      'lint',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'src/modules/example/application/use-case.ts',
    gates: [
      'arch-check',
      'build',
      'check:app-errors',
      'check:build-output',
      'check:data-ownership',
      'check:deprecation',
      'check:doc-drift',
      'check:duplication',
      'check:file-size',
      'check:folder-entries',
      'check:imports',
      'check:imports:dist',
      'check:log-redaction',
      'check:tenant-global',
      'check:tmp-scratch',
      'knip',
      'lint',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'src/modules/example/application/use-case.spec.ts',
    gates: [
      'check:doc-drift',
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:jest-specs',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'src/modules/example/domain/policy.spec.ts',
    gates: [
      'check:doc-drift',
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:jest-specs',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'src/modules/example/application/use-case.test.ts',
    gates: [
      'check:doc-drift',
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'test/unit/example.spec.ts',
    gates: [
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:jest-specs',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'test/support/helper.ts',
    gates: [
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'test/fixtures/ai-speaking/grading-no-speech.200.json',
    gates: [
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'test/cli/request-log-lookup.spec.sh',
    gates: [
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'scripts/checks/data/check-app-errors.spec.ts',
    gates: [
      'check:doc-drift',
      'check:duplication',
      'check:folder-entries',
      'lint',
      'test:jest-specs',
      'test:related',
      'type-check',
    ],
  },
  {
    path: 'scripts/checks/data/check-app-errors.ts',
    gates: [
      'check:app-errors',
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:check-app-errors',
    ],
  },
  {
    path: 'scripts/checks/changed/check-changed.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:check-changed',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/hooks/issue-triage-hook.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:issue-triage',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/structure/check-duplication-register.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:duplication-register',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/structure/check-duplication-register.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:duplication-register',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/structure/check-duplication.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:duplication',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/doc-drift/check-doc-drift.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:doc-drift',
      'type-check:scripts',
    ],
  },
  {
    // #1788: the redaction gate and its spec select each other, the way the
    // doc-drift pair does.
    path: 'scripts/checks/architecture/check-log-redaction.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'check:log-redaction',
      'lint',
      'test:log-redaction',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/architecture/check-log-redaction.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'check:log-redaction',
      'lint',
      'test:log-redaction',
      'type-check:scripts',
    ],
  },
  {
    // #1569: the scratch gate and its spec select each other, the way the
    // doc-drift and log-redaction pairs do.
    path: 'scripts/checks/structure/check-tmp-scratch.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'check:tmp-scratch',
      'lint',
      'test:tmp-scratch',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/structure/check-tmp-scratch.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'check:tmp-scratch',
      'lint',
      'test:tmp-scratch',
      'type-check:scripts',
    ],
  },
  {
    // #2429: the marker ledger and its gate select each other.
    path: 'scripts/checks/structure/check-marker-ledger.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'check:marker-ledger',
      'lint',
      'test:marker-ledger',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/structure/check-marker-ledger.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'check:marker-ledger',
      'lint',
      'test:marker-ledger',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/hooks/lint-staged-config.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:lint-staged',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/staged/check-staged.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:check-staged',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/staged/check-staged.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:check-staged',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/generate/provider-contract-refresh/fetch.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:provider-contract-refresh',
      'test:related',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/ops/capacity-benchmark/capacity-benchmark.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'check:image-digests',
      'lint',
      'test:capacity-benchmark',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/ops/monitoring/check-monitoring-config.cjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:monitoring-config',
      'type-check:scripts',
    ],
  },
  {
    path: 'prisma/schema.prisma',
    gates: [
      'build',
      'check:build-output',
      'check:data-dictionary',
      'check:imports:dist',
      'check:migrations',
      'knip',
      'lint',
      'test',
      'type-check',
    ],
  },
  { path: 'docs/guide.md', gates: ['format:check'] },
  {
    path: 'docs/adr/0001-example.md',
    gates: ['check:doc-drift', 'format:check'],
  },
  {
    path: 'docs/operations/runbook.md',
    gates: ['check:doc-drift', 'format:check'],
  },
  {
    // #1786: the workflow runs the hook and drift suites and the commit
    // range check, so their specs run beside the secret-scan suite it
    // already selected. #1789: the generated-artifact drift check too.
    path: '.github/workflows/ci.yml',
    gates: [
      'check:bun-toolchain',
      'check:image-digests',
      'format:check',
      'test:check-staged',
      'test:commit-message',
      'test:commit-messages',
      'test:doc-drift',
      'test:duplication',
      'test:duplication-register',
      'test:generated-drift',
      'test:issue-triage',
      'test:lint-staged',
      'test:secret-scan',
    ],
  },
  {
    // #1786: the commit-message range checker and its spec select each
    // other. The checker is CI-only (the static job owns the range).
    path: 'scripts/ci/commit-messages/check-commit-messages.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:commit-messages',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/ci/commit-messages/check-commit-messages.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:commit-messages',
      'type-check:scripts',
    ],
  },
  {
    // #1789: the drift check and its spec select each other. The check itself
    // is CI-only (the static job), so no local check gate maps here.
    path: 'scripts/ci/generated-drift/check-generated-drift.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:generated-drift',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/ci/generated-drift/check-generated-drift.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:generated-drift',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/architecture/check-architecture.mjs',
    gates: [
      'arch-check',
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/checks/architecture/dependency-cruiser-cache.cjs',
    gates: [
      'arch-check',
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'type-check:scripts',
    ],
  },
  {
    path: 'ops/nginx/site.conf',
    gates: ['check:doc-drift', 'check:nginx-headers', 'lint'],
  },
  {
    path: 'ops/nginx/s3-wispace-avatar-upload-limit.conf',
    gates: ['check:doc-drift', 'test:shell-specs'],
  },
  {
    path: 'src/contracts/date-time-format.ts',
    gates: [
      'arch-check',
      'build',
      'check:app-errors',
      'check:build-output',
      'check:data-ownership',
      'check:deprecation',
      'check:doc-drift',
      'check:duplication',
      'check:file-size',
      'check:imports',
      'check:imports:dist',
      'check:log-redaction',
      'check:tenant-global',
      'check:tmp-scratch',
      'knip',
      'lint',
      'test:related',
      'type-check',
      'validate:openapi',
    ],
  },
  { path: 'openapi.json', gates: ['lint', 'validate:openapi'] },
  { path: 'openapi/v1.json', gates: ['lint', 'validate:openapi'] },
  { path: 'openapi/v2.json', gates: ['lint', 'validate:openapi'] },
  {
    path: 'scripts/ci/api-compatibility/accepted-breaking-changes.json',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:api-compatibility',
    ],
  },
  { path: 'jest.config.cjs', gates: ['coverage:unit', 'lint'] },
  {
    path: 'scripts/cli/run-bun-test.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:check-changed',
      'type-check:scripts',
    ],
  },
  {
    // #1460: the gate configuration files select the gate whose behaviour
    // they control, so weakening one cannot produce a green run.
    path: 'package.json',
    gates: [
      'check:bun-toolchain',
      'check:duplication',
      'knip',
      'test:check-changed',
      'test:duplication',
    ],
  },
  // #2122: every Bun acquisition site selects the pin check.
  {
    path: '.github/workflows/sast.yml',
    gates: ['check:bun-toolchain', 'check:image-digests', 'format:check'],
  },
  { path: 'Dockerfile', gates: ['check:bun-toolchain', 'test'] },
  {
    path: '.github/actions/install-bun/action.yml',
    gates: ['check:bun-toolchain', 'check:image-digests', 'format:check'],
  },
  {
    path: 'scripts/checks/structure/check-bun-toolchain.mjs',
    gates: [
      'check:bun-toolchain',
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:bun-toolchain',
      'type-check:scripts',
    ],
  },
  { path: '.jscpd.json', gates: ['check:duplication', 'test:duplication'] },
  { path: 'bun.lock', gates: ['check:duplication', 'test:duplication'] },
  { path: 'tsconfig.json', gates: ['type-check'] },
  { path: 'tsconfig.scripts.json', gates: ['type-check:scripts'] },
  // #1787: knip.json carries the entry side of the declaration pairing.
  { path: 'knip.json', gates: ['check:declaration-registry', 'knip'] },
  // #1787: a declaration is the file side of that same pairing.
  {
    path: 'scripts/cli/cli-options.d.cts',
    gates: [
      'check:declaration-registry',
      'check:doc-drift',
      'check:folder-entries',
      'type-check',
    ],
  },
  {
    path: 'ops/vault/pgbouncer-budget.d.mts',
    gates: ['check:declaration-registry', 'check:doc-drift', 'type-check'],
  },
  { path: 'biome.json', gates: ['lint'] },
  // #1768: the remaining gate-tool configuration files follow the same rule.
  { path: '.dependency-cruiser.cjs', gates: ['arch-check'] },
  { path: '.oxlintrc.json', gates: ['lint'] },
  { path: 'nest-cli.json', gates: ['build'] },
  { path: 'tsconfig.build.json', gates: ['build'] },
  {
    // #1810: this file carries both the squawk config and the exemption list,
    // so a change to it selects the linter and the gate that keeps that list
    // inside the historical baseline.
    path: '.squawk.toml',
    gates: ['check:migration-exemptions', 'check:migrations'],
  },
  {
    // #1777: the spec that pins the cached format:check command and proves
    // the cache cannot mask a real finding. `scripts/` is a doc-drift input,
    // so the gate set is widened by that layer.
    path: 'scripts/checks/changed/format-check-cache.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:format-check',
      'type-check:scripts',
    ],
  },
  {
    // #1779: the tested secret-scan plan, and the spec that pins both the
    // decision and the workflow wiring that applies it.
    path: 'scripts/ci/secret-scan/secret-scan-plan.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:secret-scan',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/ci/secret-scan/secret-scan-plan.spec.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:secret-scan',
      'type-check:scripts',
    ],
  },
  { path: '.prettierrc', gates: ['format:check'] },
  { path: '.prettierignore', gates: ['format:check'] },
  { path: '.lintstagedrc', gates: ['test:lint-staged'] },
  // #1767: each husky hook selects the gate that asserts its content.
  {
    path: '.husky/pre-commit',
    gates: ['test:check-staged', 'test:lint-staged'],
  },
  { path: '.husky/commit-msg', gates: ['test:commit-message'] },
  // #1767: the whole checker directory selects the suite that exercises it,
  // not only its accepted-breaking-changes list.
  {
    path: 'scripts/ci/api-compatibility/check-release.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:api-compatibility',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/ci/api-compatibility/check.mjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:api-compatibility',
      'type-check:scripts',
    ],
  },
  {
    path: 'scripts/ci/api-compatibility/fixtures/example.json',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:api-compatibility',
    ],
  },
  { path: '.swcrc', gates: ['build'] },
  {
    path: 'ops/monitoring/alert.rules.yml',
    gates: [
      'check:doc-drift',
      'check:image-digests',
      'format:check',
      'test:monitoring-config',
    ],
  },
  {
    path: 'scripts/ops/host-jobs/container-watchdog.sh',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:shell-specs',
    ],
  },
  {
    path: 'scripts/ops/backups/restore-postgres-rehearsal.sh',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:shell-specs',
    ],
  },
  {
    path: 'scripts/ops/monitoring/probe-sandbox-mint.sh',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:shell-specs',
    ],
  },
  {
    path: 'scripts/ops/blue-green/blue-green-host.sh',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:shell-specs',
    ],
  },
  {
    path: 'scripts/ops/logs/request-log-lookup.sh',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:shell-specs',
    ],
  },
  {
    path: 'scripts/ops/logs/prune-deploy-log-snapshots.sh',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:shell-specs',
    ],
  },
  {
    path: 'ops/nginx/aihub-nginx-apply',
    gates: ['check:doc-drift', 'test:shell-specs'],
  },
  {
    path: 'ops/logs/30-aihub-app-logs.conf',
    gates: ['check:doc-drift', 'test:shell-specs'],
  },
  {
    path: 'ops/logs/aihub-app-logrotate',
    gates: ['check:doc-drift', 'test:shell-specs'],
  },
  {
    path: 'docker-compose.production.yml',
    gates: ['check:compose', 'check:image-digests', 'format:check'],
  },
  {
    path: 'docker-compose.yml',
    gates: ['check:compose', 'check:image-digests', 'format:check'],
  },
  {
    path: 'ops/firewall/guard.Dockerfile',
    gates: ['check:doc-drift'],
  },
  {
    path: 'scripts/ci/image/image-boot-check.sh',
    // The #1766 no-gate answer stays empty of content gates; the folder count
    // is not added to it (#1347), so this maps to documentation drift only.
    gates: ['check:doc-drift'],
  },
  {
    path: 'scripts/ci/image/host-job-image-check.cjs',
    gates: [
      'check:doc-drift',
      'check:folder-entries',
      'lint',
      'test:related',
      'type-check:scripts',
    ],
  },
];

/** @param {readonly string[]} paths */
function gatesFor(paths) {
  const plan = planChangedFiles(paths);
  if (plan.fullVerify === true) throw new Error('expected a changed-file plan');
  return plan.gates;
}

await test('Operator CLI edits select the folder-entry ceiling gate (#1507)', () => {
  for (const group of ['commands', 'sweeps', 'clients', 'shared']) {
    const gates = gatesFor([`src/cli/${group}/example.ts`]);
    assert.ok(gates.includes('check:folder-entries'), group);
  }
});

for (const { path, gates } of pathCases) {
  await test(`${path} maps to its exact gates`, () => {
    assert.deepEqual(planChangedFiles([path]).gates, gates);
  });
}

await test('a changed non-TypeScript spec does not select the Jest gate (#1631)', () => {
  const gates = gatesFor(['scripts/checks/changed/check-changed.spec.mjs']);
  assert.ok(!gates.includes('test:jest-specs'));
});

await test('a test-only diff skips production-only gates (#1634)', () => {
  const gates = gatesFor(['src/modules/example/application/use-case.spec.ts']);
  for (const gate of [
    'build',
    'knip',
    'check:app-errors',
    'check:build-output',
    'check:data-ownership',
    'check:imports:dist',
  ]) {
    assert.ok(!gates.includes(gate), `${gate} must not run for a spec diff`);
  }
});

await test('a mixed diff keeps the full union of gates (#1634)', () => {
  const mixed = gatesFor([
    'src/modules/example/application/use-case.ts',
    'src/modules/example/application/use-case.spec.ts',
  ]);
  assert.deepEqual(mixed, [
    'arch-check',
    'build',
    'check:app-errors',
    'check:build-output',
    'check:data-ownership',
    'check:deprecation',
    'check:doc-drift',
    'check:duplication',
    'check:file-size',
    'check:folder-entries',
    'check:imports',
    'check:imports:dist',
    'check:log-redaction',
    'check:tenant-global',
    'check:tmp-scratch',
    'knip',
    'lint',
    'test:jest-specs',
    'test:related',
    'type-check',
  ]);
});

await test('the full Bun gate replaces related Bun tests and keeps focused Jest (#2099)', () => {
  const { gates } = planChangedFiles([
    'prisma/schema.prisma',
    'src/common/is-record.spec.ts',
  ]);
  assert.deepEqual(
    gates?.filter((gate) => gate.startsWith('test')),
    ['test', 'test:jest-specs'],
  );
});

await test('the Jest gate gets the changed specs that still exist, normalized and sorted (#1631)', () => {
  const files = [
    'src/b.spec.ts',
    'src\\a.spec.ts',
    'src/gone.spec.ts',
    'scripts/x.spec.mjs',
    'src/c.ts',
  ];
  assert.deepEqual(
    gateInvocation('test:jest-specs', files, (p) => p !== 'src/gone.spec.ts'),
    {
      script: 'test:jest-specs',
      args: ['src/a.spec.ts', 'src/b.spec.ts'],
    },
  );
});

await test('the Jest gate has nothing to run when every changed spec was deleted (#1631)', () => {
  assert.equal(
    gateInvocation('test:jest-specs', ['src/gone.spec.ts'], () => false),
    undefined,
  );
});

await test('other gates run with no arguments (#1631)', () => {
  assert.deepEqual(gateInvocation('lint', ['src/a.spec.ts']), {
    script: 'lint',
    args: [],
  });
});

await test('the Jest gate script takes paths last, runs no coverage and passes on ignored specs (#1631)', () => {
  const packageJson = /** @type {{scripts: Record<string, string>}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const command = packageJson.scripts[GATE_COMMANDS['test:jest-specs']] ?? '';
  // A spec in `testPathIgnorePatterns` is "no tests found" to Jest; the flag
  // keeps that from failing the gate.
  assert.ok(command.includes('--passWithNoTests'));
  assert.ok(command.includes('--coverage=false'));
  // `bun run` appends the paths to the end of the command.
  assert.ok(command.endsWith('--runTestsByPath'));
});

await test('a domain source file still runs type-check and related specs', () => {
  const gates = gatesFor(['src/modules/example/domain/policy.ts']);
  assert.ok(gates.includes('type-check'));
  assert.ok(gates.includes('test:related'));
  assert.ok(gates.includes('check:domain-globals'));
});

await test('changed source paths keep the documentation path check selected', () => {
  assert.ok(
    gatesFor(['src/modules/removed-operation.ts']).includes('check:doc-drift'),
  );
});

await test('CodeRabbit config inputs select drift, formatting and behavior checks', () => {
  for (const path of [
    'AGENTS.md',
    '.claude/agents/api.md',
    '.claude/rules/security.md',
    '.coderabbit.yaml',
  ]) {
    assert.deepEqual(gatesFor([path]), [
      'check:doc-drift',
      'format:check',
      'test:doc-drift',
    ]);
  }
  for (const path of [
    'scripts/generate/coderabbit-config.mjs',
    'scripts/generate/generate-coderabbit-config.ts',
  ]) {
    const gates = gatesFor([path]);
    assert.ok(gates.includes('test:doc-drift'));
    assert.ok(gates.includes('type-check:scripts'));
  }
});

await test('the Bun runner defaults to TypeScript unit specs', () => {
  assert.equal(buildBunTestArgs([]).at(-1), '.spec.ts');
});

await test('the Bun runner never loads a local .env file (#1627)', () => {
  for (const args of [[], ['--', 'test/example.spec.ts'], ['--', '--watch']]) {
    assert.ok(buildBunTestArgs(args).includes('--no-env-file'));
  }
});

await test('the Bun runner accepts a focused spec path', () => {
  assert.equal(
    buildBunTestArgs(['--', 'test/example.spec.ts']).at(-1),
    'test/example.spec.ts',
  );
});

await test('the Bun runner preserves substring and directory filters', () => {
  for (const filter of [
    'writing-chart-upload',
    'src/modules/writing/chart-uploads/domain',
  ]) {
    const args = buildBunTestArgs(['--', filter]);
    assert.ok(args.includes(filter));
    assert.notEqual(args.at(-1), '.spec.ts');
  }
});

await test('the Bun runner keeps the default when -t has a separate value', () => {
  assert.equal(
    buildBunTestArgs(['--', '-t', 'writing chart upload']).at(-1),
    '.spec.ts',
  );
});

await test('the Bun runner forwards changed and watch options with default specs', () => {
  const args = buildBunTestArgs(['--', '--changed=no-such-ref', '--watch'], 3);
  assert.ok(args.includes('--changed=no-such-ref'));
  assert.ok(args.includes('--watch'));
  assert.ok(!args.some((arg) => arg.startsWith('--parallel')));
  assert.equal(args.at(-1), '.spec.ts');
});

await test('changed specs are selected from the fork point, not the tip of main', () => {
  assert.equal(
    forkPoint('origin/main', (ref) => `fork-of-${ref}`),
    'fork-of-origin/main',
  );
  assert.equal(
    forkPoint('origin/main', () => {
      throw new Error('no merge base');
    }),
    'origin/main',
  );
});

await test('only broad unit runs queue for the machine', () => {
  for (const args of [[], ['--changed=no-such-ref'], ['--', '-t', 'name']]) {
    assert.equal(isBroadRun(args), true, args.join(' '));
  }
  for (const args of [
    ['--', './test/example.spec.ts'],
    ['--', 'src/modules/writing'],
    ['--watch'],
  ]) {
    assert.equal(isBroadRun(args), false, args.join(' '));
  }
});

await test('a second broad unit run waits until the first one releases the lane', async () => {
  // An ephemeral port, so a real unit run on this machine cannot interfere.
  const probe = createServer();
  await new Promise((resolve) => {
    probe.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    probe.address()
  );
  await new Promise((resolve) => {
    probe.close(() => resolve(undefined));
  });

  /** @type {string[]} */
  const lines = [];
  const options = {
    port,
    pollMs: 5,
    log: (/** @type {string} */ line) => lines.push(line),
  };
  const releaseFirst = await acquireUnitLane(options);
  let secondStarted = false;
  const second = acquireUnitLane(options).then((release) => {
    secondStarted = true;
    return release;
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 40);
  });
  assert.equal(secondStarted, false);
  assert.equal(lines.length, 1);

  // A wait past the limit runs anyway instead of blocking for ever.
  const unlocked = await acquireUnitLane({ ...options, waitMs: 0 });
  unlocked();
  assert.match(lines.at(-1) ?? '', /without the unit lane lock/);

  releaseFirst();
  (await second)();
});

await test('the unit lane adds workers only when memory allows, and never in CI', () => {
  const GiB = 1024 ** 3;
  assert.equal(testWorkers({ env: {}, freeBytes: 0.5 * GiB }), 1);
  assert.equal(testWorkers({ env: {}, freeBytes: 2 * GiB }), 3);
  assert.equal(testWorkers({ env: {}, freeBytes: 64 * GiB }), 6);
  assert.equal(testWorkers({ env: { CI: 'true' }, freeBytes: 64 * GiB }), 1);
  assert.ok(buildBunTestArgs([], 3).includes('--parallel=3'));
  assert.ok(!buildBunTestArgs([], 1).some((arg) => arg.startsWith('--par')));
});

await test('wrappers whose directory has no co-located suite select documentation drift only (#1460)', () => {
  for (const path of [
    'scripts/ops/firewall/docker-user-guard.sh',
    'scripts/ops/speaking/speaking-gateway-smoke.sh',
  ]) {
    assert.deepEqual(planChangedFiles([path]).gates, ['check:doc-drift']);
  }
});

await test('the shell-spec gate selects test/ suites for blue-green and log wrappers (#1764)', () => {
  const listDir = (/** @type {string} */ dir) => {
    if (dir === 'test/ops/blue-green') {
      return [
        'blue-green-readiness.spec.sh',
        'blue-green-config-retention.spec.sh',
        'blue-green-resume.spec.sh',
        'blue-green-rollback-image.spec.sh',
        'blue-green-upstream.spec.sh',
        'blue-green-edge-monitor.spec.sh',
        'blue-green-spec-helpers.sh',
        'other.spec.sh',
      ];
    }
    if (dir === 'test/ops/blue-green/route') {
      return ['blue-green-route-review.spec.sh', 'other.spec.sh'];
    }
    if (dir === 'test/ops/probes') {
      return ['app-log-sink-config.spec.sh', 'other.spec.sh'];
    }
    if (dir === 'test/cli') {
      return [
        'request-log-lookup.spec.sh',
        'prune-deploy-log-snapshots.spec.sh',
        'other.spec.sh',
      ];
    }
    return [];
  };

  assert.deepEqual(
    gateInvocation(
      'test:shell-specs',
      ['scripts/ops/blue-green/rate-counter-cutover.sh'],
      () => true,
      listDir,
    ),
    {
      script: 'test:shell-specs',
      args: [
        'test/ops/blue-green/blue-green-config-retention.spec.sh',
        'test/ops/blue-green/blue-green-edge-monitor.spec.sh',
        'test/ops/blue-green/blue-green-readiness.spec.sh',
        'test/ops/blue-green/blue-green-resume.spec.sh',
        'test/ops/blue-green/blue-green-rollback-image.spec.sh',
        'test/ops/blue-green/blue-green-upstream.spec.sh',
        'test/ops/blue-green/route/blue-green-route-review.spec.sh',
      ],
    },
  );

  assert.deepEqual(
    gateInvocation(
      'test:shell-specs',
      ['ops/nginx/aihub-nginx-apply'],
      () => true,
      listDir,
    ),
    {
      script: 'test:shell-specs',
      args: ['test/ops/probes/app-log-sink-config.spec.sh'],
    },
  );
  assert.deepEqual(
    gateInvocation(
      'test:shell-specs',
      ['ops/logs/30-aihub-app-logs.conf'],
      () => true,
      listDir,
    ),
    {
      script: 'test:shell-specs',
      args: ['test/ops/probes/app-log-sink-config.spec.sh'],
    },
  );
  // #2008: the operator-installed S3 ingress fragment selects its own proof.
  assert.deepEqual(
    gateInvocation(
      'test:shell-specs',
      ['ops/nginx/s3-wispace-avatar-upload-limit.conf'],
      () => true,
      listDir,
    ),
    {
      script: 'test:shell-specs',
      args: ['test/ops/avatar-upload-limit.spec.sh'],
    },
  );

  assert.deepEqual(
    gateInvocation(
      'test:shell-specs',
      ['scripts/ops/logs/request-log-lookup.sh'],
      () => true,
      listDir,
    ),
    {
      script: 'test:shell-specs',
      args: ['test/cli/request-log-lookup.spec.sh'],
    },
  );
  assert.deepEqual(
    gateInvocation(
      'test:shell-specs',
      ['scripts/ops/logs/prune-deploy-log-snapshots.sh'],
      () => true,
      listDir,
    ),
    {
      script: 'test:shell-specs',
      args: ['test/cli/prune-deploy-log-snapshots.spec.sh'],
    },
  );
});

await test('SAST-only CodeQL inputs select no local gate and say so (#1460)', () => {
  for (const path of [
    '.github/codeql/triage.json',
    '.github/codeql/queries/RawSqlInjection.ql',
    '.github/codeql/tests/raw-sql/raw-sql.expected',
  ]) {
    // The explicit no-gate answer is observable as its own full-verify
    // reason, distinct from an unclassified path naming the file.
    assert.deepEqual(planChangedFiles([path]), {
      fullVerify: true,
      reason: 'no gate can break the changed files',
    });
  }
});

await test('a no-gate path does not force the full loop onto its mixed diff (#1460)', () => {
  assert.deepEqual(
    planChangedFiles(['.github/codeql/triage.json', 'docs/guide.md']).gates,
    ['format:check'],
  );
});

await test('Vault policies and templates select no local gate and say so (#1767)', () => {
  // Provisioning is a deploy action: no local gate reads these files, so the
  // recorded answer is a no-gate diff rather than an unclassified fall-through.
  // `ops/` is also a documentation-drift input, so the answer is doc drift
  // alone, and `check:doc-drift` passing means every other gate is genuinely
  // unaffected by the change.
  for (const path of [
    'ops/vault/policies/aihub-production-runtime.hcl',
    'ops/vault/agent/aihub-runtime.hcl',
    'ops/vault/templates/runtime-secrets.json.ctmpl',
  ]) {
    assert.deepEqual(planChangedFiles([path]).gates, ['check:doc-drift']);
  }
});

await test('all PgBouncer template changes run their selector spec (#2143)', () => {
  for (const path of [
    'ops/vault/templates/pgbouncer.ini.ctmpl',
    'ops/vault/templates/pgbouncer-userlist.txt.ctmpl',
    'ops/vault/templates/pgbouncer-metrics-credentials.json.ctmpl',
  ]) {
    assert.deepEqual(planChangedFiles([path]).gates, [
      'check:doc-drift',
      'test',
    ]);
  }
});

await test('a Vault template change does not force the full loop onto its mixed diff (#1767)', () => {
  assert.deepEqual(
    planChangedFiles([
      'ops/vault/templates/runtime-secrets.json.ctmpl',
      'docs/guide.md',
    ]).gates,
    ['check:doc-drift', 'format:check'],
  );
});

await test('the shell-spec gate gets the co-located suites of the changed wrappers (#1460)', () => {
  const listDir = (/** @type {string} */ dir) =>
    dir === 'scripts/ops/host-jobs'
      ? [
          'container-watchdog.spec.sh',
          'host-scheduled-job.spec.sh',
          'install-host-jobs.sh',
        ]
      : [];
  assert.deepEqual(
    gateInvocation(
      'test:shell-specs',
      [
        'scripts/ops/host-jobs/container-watchdog.sh',
        'scripts\\ops\\host-jobs\\install-host-jobs.sh',
        'scripts/ops/speaking/speaking-gateway-smoke.sh',
        'src/a.ts',
      ],
      () => true,
      listDir,
    ),
    {
      script: 'test:shell-specs',
      args: [
        'scripts/ops/host-jobs/container-watchdog.spec.sh',
        'scripts/ops/host-jobs/host-scheduled-job.spec.sh',
      ],
    },
  );
});

await test('the shell-spec gate has nothing to run when no changed wrapper exists', () => {
  assert.equal(
    gateInvocation(
      'test:shell-specs',
      ['scripts/ops/host-jobs/gone.sh'],
      () => false,
    ),
    undefined,
  );
});

await test('the shell-spec gate script runs the selected suites through bash', () => {
  const packageJson = /** @type {{scripts: Record<string, string>}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const command = packageJson.scripts[GATE_COMMANDS['test:shell-specs']] ?? '';
  assert.ok(command.includes('run-shell-specs.mjs'));
});

await test('unknown paths force full verification, including mixed changes', () => {
  assert.deepEqual(planChangedFiles(['new-file.bin']), {
    fullVerify: true,
    reason: 'unclassified path: new-file.bin',
  });
  assert.equal(
    planChangedFiles(['src/modules/example/domain/policy.ts', 'new-file.bin'])
      .fullVerify,
    true,
  );
});

await test('empty changed set forces full verification rather than doing nothing', () => {
  assert.equal(planChangedFiles([]).fullVerify, true);
});

await test('changed files union committed, staged, unstaged, and untracked paths', () => {
  const outputs = new Map([
    ['merge-base HEAD origin/main', 'merge-base-sha'],
    ['diff --no-renames --name-only merge-base-sha HEAD', 'committed.ts'],
    ['diff --no-renames --name-only', 'unstaged.ts'],
    ['diff --no-renames --cached --name-only', 'staged.ts'],
    ['ls-files --others --exclude-standard', 'new.ts'],
  ]);
  assert.deepEqual(
    resolveChangedFiles((args) => outputs.get(args.join(' ')) ?? ''),
    ['committed.ts', 'unstaged.ts', 'staged.ts', 'new.ts'],
  );
});

await test('renames preserve the old documentation path for gate selection', () => {
  const outputs = new Map([
    ['merge-base HEAD origin/main', 'merge-base-sha'],
    [
      'diff --no-renames --name-only merge-base-sha HEAD',
      'docs/adr/0001-retired.md\ndocs/history/0001-retired.md',
    ],
    ['diff --no-renames --name-only', ''],
    ['diff --no-renames --cached --name-only', ''],
    ['ls-files --others --exclude-standard', ''],
  ]);
  const files = resolveChangedFiles(
    (args) => outputs.get(args.join(' ')) ?? '',
  );

  assert.deepEqual(files, [
    'docs/adr/0001-retired.md',
    'docs/history/0001-retired.md',
  ]);
  assert.ok(gatesFor(files).includes('check:doc-drift'));
});

await test('unresolvable git state falls back to full verify and runs no reduced gate', async () => {
  let fallbackCalls = 0;
  /** @type {string[]} */
  const gateCalls = [];
  const result = await runCheckChanged({
    resolveFiles: () => {
      throw new Error('origin/main is missing');
    },
    runFullVerify: () => {
      fallbackCalls += 1;
    },
    runGate: (name) => gateCalls.push(name),
    runBatchGates: async () => ({ failed: [] }),
  });
  assert.equal(result, 'full-verify');
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(gateCalls, []);
});

await test('plans independent gates as one concurrent batch and keeps dependents sequential', async () => {
  /** @type {string[]} */
  const order = [];
  const result = await runCheckChanged({
    resolveFiles: () => ['src/modules/example/domain/policy.ts'],
    runGate: async (gate) => {
      order.push(`gate:${gate}`);
      return 0;
    },
    runBatchGates: async (/** @type {string[]} */ gates, heavy) => {
      if (heavy === true) {
        order.push(`heavy:${gates.join(',')}`);
        return { failed: [] };
      }
      order.push(`batch:${gates.join(',')}`);
      assert.deepEqual(gates, [
        'check:data-ownership',
        'check:deprecation',
        'check:doc-drift',
        'check:domain-globals',
        'check:file-size',
        'check:imports',
        'check:log-redaction',
        'check:tenant-global',
        'check:tmp-scratch',
      ]);
      return { failed: [] };
    },
    runFullVerify: () => undefined,
  });

  assert.equal(result, 'passed');
  assert.deepEqual(order.slice(0, 2), [
    'batch:check:data-ownership,check:deprecation,check:doc-drift,check:domain-globals,check:file-size,check:imports,check:log-redaction,check:tenant-global,check:tmp-scratch',
    'heavy:type-check,lint,arch-check,check:duplication,knip,check:app-errors,check:folder-entries',
  ]);
  // The two `dist/` checks read what the build wrote, so they stay in order.
  assert.deepEqual(order.slice(2), [
    'gate:build',
    'gate:check:build-output',
    'gate:check:imports:dist',
    'gate:test:related',
  ]);
  // The unit lane takes minutes, so every quicker gate reports before it.
  assert.equal(order.at(-1), 'gate:test:related');
});

await test('reports the failing concurrent gate and stops dependent gates', async () => {
  /** @type {string[]} */
  const order = [];
  const result = await runCheckChanged({
    resolveFiles: () => ['src/modules/example/domain/policy.ts'],
    runGate: async (gate) => {
      order.push(gate);
      return 0;
    },
    runBatchGates: async () => {
      order.push('batch');
      return { failed: ['check:file-size'] };
    },
    runFullVerify: () => undefined,
  });

  assert.equal(result, 'check:file-size');
  assert.deepEqual(order, ['batch']);
});

await test('a failing heavy gate stops the build and the unit lane', async () => {
  /** @type {string[]} */
  const order = [];
  const result = await runCheckChanged({
    resolveFiles: () => ['src/modules/example/domain/policy.ts'],
    runGate: async (gate) => {
      order.push(gate);
      return 0;
    },
    runBatchGates: async (_gates, heavy) => ({
      failed: heavy === true ? ['type-check'] : [],
    }),
    runFullVerify: () => undefined,
  });

  assert.equal(result, 'type-check');
  assert.deepEqual(order, []);
});

await test('keeps a single batchable gate sequential', async () => {
  /** @type {string[]} */
  const order = [];
  const result = await runCheckChanged({
    resolveFiles: () => ['docs/guide.md'],
    runGate: async (gate) => {
      order.push(`gate:${gate}`);
      return 0;
    },
    runBatchGates: async () => {
      order.push('batch');
      return { failed: [] };
    },
    runFullVerify: () => undefined,
  });

  assert.equal(result, 'passed');
  assert.equal(order.includes('batch'), false);
  assert.deepEqual(order, ['gate:format:check']);
});

await test('buffers concurrent gate output in declared order and names the failure', async () => {
  /** @type {string[]} */
  const lines = [];
  const outcome = await runBatch({
    gates: ['check:file-size', 'check:imports', 'check:deprecation'],
    freeBytes: 5 * 256 * 1024 ** 2,
    run: async (/** @type {string} */ gate) => {
      await new Promise((resolve) =>
        setTimeout(resolve, gate === 'check:file-size' ? 20 : 1),
      );
      return gate === 'check:imports'
        ? { code: 1, output: `${gate} failed\n` }
        : { code: 0, output: `${gate} output\n` };
    },
    log: (line) => lines.push(line),
    error: (line) => lines.push(line),
  });

  assert.equal(outcome.peakInFlight, 3);
  assert.deepEqual(outcome.failed, ['check:imports']);
  assert.deepEqual(
    lines.filter((line) => line.startsWith('$ ')),
    ['$ bun run check:imports'],
  );
  assert.ok(lines.includes('check:imports failed'));
  assert.ok(!lines.includes('check:batch: also failed check:imports'));
});

await test('the entry-point comparison holds on both path shapes', () => {
  // pathToFileURL reads a path in the running platform's syntax, so each
  // platform checks its own argv shape: a Windows path is relative on Linux.
  const [moduleUrl, argv1] =
    process.platform === 'win32'
      ? [
          'file:///D:/repo/scripts/checks/changed/check-changed.mjs',
          String.raw`D:\repo\scripts\checks\changed\check-changed.mjs`,
        ]
      : [
          'file:///repo/scripts/checks/changed/check-changed.mjs',
          '/repo/scripts/checks/changed/check-changed.mjs',
        ];
  assert.equal(
    isEntryPoint(moduleUrl, argv1),
    true,
    'the argv path must match, or the script exits 0 having run nothing',
  );
  assert.equal(
    isEntryPoint(
      'file:///repo/scripts/checks/changed/check-changed.mjs',
      '/repo/scripts/checks/other.mjs',
    ),
    false,
  );
  assert.equal(
    isEntryPoint('file:///repo/check-changed.mjs', undefined),
    false,
  );
});

await test('all gates in bun run verify have commands and a tested path mapping', () => {
  const packageJson = /** @type {{scripts: Record<string, string>}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const invoked = [
    ...packageJson.scripts.verify.matchAll(/\bbun run\s+([\w:-]+)/g),
  ]
    .map((match) => match[1] ?? '')
    .filter((gate) => gate !== 'generate:prisma-contract');
  assert.equal(
    [
      ...packageJson.scripts.verify.matchAll(
        /\bbun run\s+generate:prisma-contract\b/g,
      ),
    ].length,
    1,
  );
  // `check:batch` is one step that runs several gates. The guarantee is about
  // the gates, so expand the step into its declared members rather than letting
  // a single step name stand in for the coverage of eleven.
  /** @type {Readonly<Record<string, string>>} */
  const verifyAliases = {
    'knip:verify': 'knip',
    'lint:verify': 'lint',
    'type-check:verify': 'type-check',
    'test:verify': 'test',
    'build:verify': 'build',
  };
  const expanded = invoked.flatMap((gate) =>
    gate === 'check:batch' ? BATCHED_GATES : [verifyAliases[gate] ?? gate],
  );
  const mapped = new Set(pathCases.flatMap(({ gates }) => gates));
  for (const gate of expanded) {
    assert.ok(
      Object.hasOwn(GATE_COMMANDS, gate),
      `missing command for verify gate ${gate}`,
    );
    assert.ok(
      mapped.has(gate),
      `verify gate ${gate} has no tested path mapping`,
    );
  }
  // The batch is a verify-chain step only. The subset gate keeps selecting
  // individual gates, because narrowing to fewer checks is its whole purpose.
  assert.ok(!Object.hasOwn(GATE_COMMANDS, 'check:batch'));
  assert.ok(invoked.includes('check:batch'));
});

await test('CI runs every gate that verify runs, so verify can stay optional locally', () => {
  const packageJson = /** @type {{scripts: Record<string, string>}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  /** @type {Readonly<Record<string, string>>} */
  const ciName = {
    'generate:prisma-contract': 'generate:prisma-contract',
    'knip:verify': 'knip',
    'lint:verify': 'lint',
    'type-check:verify': 'type-check',
    'test:verify': 'coverage:unit',
    'build:verify': 'build',
    'check:duplication': 'check:duplication:full',
  };
  const missing = [
    ...packageJson.scripts.verify.matchAll(/\bbun run\s+([\w:-]+)/g),
  ]
    .map((match) => match[1] ?? '')
    .flatMap((gate) => (gate === 'check:batch' ? VERIFY_GATES : [gate]))
    .map((gate) => ciName[gate] ?? gate)
    .filter((gate) => !new RegExp(`bun run ${gate}(?![\\w:-])`).test(workflow));
  assert.deepEqual(missing, []);
});

await test('check:changed stays out of verify and CI', () => {
  const packageJson = /** @type {{scripts: Record<string, string>}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.ok(!packageJson.scripts.verify.includes('check:changed'));
  assert.ok(!workflow.includes('check:changed'));
});

// #1766: the compose gate runs the same two validators CI runs, over the same
// rendered production config, so a compose change exercises locally what CI
// would catch.
await test('check:compose runs the validators CI runs over the rendered config', () => {
  const packageJson = /** @type {{scripts: Record<string, string>}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const command = packageJson.scripts[GATE_COMMANDS['check:compose']] ?? '';
  assert.ok(
    command.includes('docker-compose.production.yml'),
    'the compose gate must render the production compose file',
  );
  assert.ok(
    command.includes('scripts/ci/compose/check-production-compose-logs.cjs'),
    'the compose gate must run the log-bounds validator',
  );
  assert.ok(
    command.includes('scripts/ci/compose/check-trusted-proxy-compose.cjs'),
    'the compose gate must run the trusted-proxy validator',
  );
  assert.ok(
    command.includes('scripts/ci/compose/check-runtime-tier-compose.cjs'),
    'the compose gate must run the Runtime tier validator',
  );
});

// #1766: the image gate CI runs — build the production image, check the
// shipped paths, boot it and wait for health — needs a docker daemon and a
// multi-minute production build, so it proves unrunnable on the dev hosts
// this repo is edited on. The no-gate answer is recorded instead of a gate
// that fails everywhere; the full loop still answers for these files.
await test('image inputs select no local gate and say so (#1766)', () => {
  // The root Dockerfile is the exception since #2122: it acquires Bun, so the
  // pin check reads it. The other image inputs still have no local gate.
  assert.deepEqual(planChangedFiles(['Dockerfile']).gates, [
    'check:bun-toolchain',
    'test',
  ]);
  for (const path of [
    'ops/firewall/guard.Dockerfile',
    'ops/monitoring/ssh-tunnel.Dockerfile',
    'scripts/ci/image/image-boot-check.sh',
  ]) {
    assert.deepEqual(planChangedFiles([path]).gates, ['check:doc-drift']);
  }
});

// #1539: editing the architecture checker or its cache helper selects the
// architecture gate directly rather than relying on test:related.
await test('check-architecture edits select the architecture gate directly (#1539)', () => {
  for (const path of [
    'scripts/checks/architecture/check-architecture.mjs',
    'scripts/checks/architecture/dependency-cruiser-cache.cjs',
  ]) {
    assert.ok(
      gatesFor([path]).includes('arch-check'),
      `${path} must select arch-check`,
    );
  }
});
