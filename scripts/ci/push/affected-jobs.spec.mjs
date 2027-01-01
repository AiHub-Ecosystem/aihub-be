/// <reference types="node" />

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { bashExecutable } from '../../../test/support/runtime/bash.ts';
import {
  AREAS,
  CI_JOBS,
  VERIFY_ONLY_CHECKS,
  affectedJobs,
  diffRange,
  planCiJobs,
} from './affected-jobs.mjs';
import { pushPathPatterns, pushRunsCi } from './ci-push-filter.cjs';

/**
 * #1796: the detector decides which CI lanes a change can break. These pin the
 * fail-open rule, the areas the issue names, the eight #941 checks, and the
 * workflow wiring that applies the answer.
 */

const BASE = 'e74c84ddd5094275105f12a9e4a4158864aec64b';
const HEAD = '90274f2594596d556cff7e431157db374b722504';
const NULL = '0000000000000000000000000000000000000000';
const WORKFLOW = readFileSync('.github/workflows/ci.yml', 'utf8').replace(
  /\r\n/g,
  '\n',
);
const GUIDE = 'docs/integration-guide.md';
const PLAIN_DOC = 'docs/agents/triage-labels.md';

/** @param {string[]} files */
function plan(files) {
  return affectedJobs(files);
}

await test('a documentation-only change runs the static lane', () => {
  const { jobs, fallback } = plan(['docs/adr/0001-example.md']);
  assert.equal(fallback, undefined);
  assert.deepEqual(
    Object.entries(jobs)
      .filter(([, runs]) => runs)
      .map(([job]) => job),
    ['static'],
  );
});

await test('a source change runs every lane that compiles, tests or boots src', () => {
  const { jobs } = plan(['src/modules/speaking/grading/application/grade.ts']);
  for (const job of [
    'static',
    'test',
    'database',
    'tenant-isolation',
    'build',
    'image',
  ])
    assert.equal(jobs[/** @type {keyof typeof jobs} */ (job)], true, job);
  // The audit lane reads the dependency graph, which a source file cannot change.
  assert.equal(jobs.audit, false);
});

await test('coverage runs only when all three coverage lanes ran', () => {
  assert.equal(
    plan(['src/modules/speaking/grading/application/grade.ts']).jobs.coverage,
    true,
  );

  // A docs change selects no coverage lane, so the merge has nothing to read.
  assert.equal(plan(['docs/adr/0001-example.md']).jobs.coverage, false);

  // The prisma lane and the modules lane together still miss tenant-isolation.
  const partial = plan(['test/db/shared/database.ts']);
  assert.equal(partial.jobs.coverage, true);
  assert.equal(
    plan(['src/modules/speaking/grading/application/grade.ts']).jobs[
      'tenant-isolation'
    ],
    true,
  );
});

await test('the areas the issue names each have a row', () => {
  const areas = AREAS.map(({ area }) => area).join(' | ');
  for (const expected of [
    'src/contracts and src/catalog',
    'src/modules',
    'prisma/migrations',
    'scripts',
    'the deploy manifest',
  ])
    assert.match(areas, new RegExp(expected), expected);
});

await test('every verify-only check from #941 can select the static lane', () => {
  const mapped = new Set(AREAS.flatMap(({ checks }) => checks ?? []));
  for (const check of VERIFY_ONLY_CHECKS)
    assert.ok(mapped.has(check), `${check} is never claimed by a row`);
});

await test('a path no row claims runs every job instead of skipping', () => {
  const { jobs, fallback } = plan(['notes/scratch.txt']);
  assert.equal(
    fallback !== undefined,
    true,
    'an unclassified path must report a fallback',
  );
  for (const job of CI_JOBS) assert.equal(jobs[job], true, job);
});

await test('all production PgBouncer template changes run the database lane (#2143)', () => {
  const paths = [
    'ops/vault/templates/pgbouncer.ini.ctmpl',
    'ops/vault/templates/pgbouncer-userlist.txt.ctmpl',
    'ops/vault/templates/pgbouncer-metrics-credentials.json.ctmpl',
  ];
  for (const path of paths) {
    const { jobs, fallback } = plan([path]);
    assert.equal(fallback, undefined, path);
    assert.equal(jobs.database, true, path);
  }
  // Unrelated Vault templates stay outside the database lane.
  assert.equal(
    plan(['ops/vault/templates/runtime-secrets.json.ctmpl']).jobs.database,
    false,
  );
});

await test('a degraded-mode matrix change runs the unit lane (#2019)', () => {
  // The proof-map spec in the unit lane reads the matrix, so a row change must
  // run it.
  const { jobs, fallback } = plan([
    'docs/superpowers/specs/2026-09-07-aihub/14-degraded-mode-matrix.md',
  ]);
  assert.equal(fallback, undefined);
  assert.equal(jobs.test, true);
  // Another spec chapter stays documentation-only.
  assert.equal(
    plan([
      'docs/superpowers/specs/2026-09-07-aihub/07-reliability-and-errors.md',
    ]).jobs.test,
    false,
  );
});

await test('an empty change set runs every job', () => {
  const { jobs, fallback } = plan([]);
  assert.equal(fallback !== undefined, true);
  for (const job of CI_JOBS) assert.equal(jobs[job], true, job);
});

await test('a pull request diffs base..head', () => {
  assert.deepEqual(
    diffRange({ event: 'pull_request', baseSha: BASE, headSha: HEAD }),
    {
      range: `${BASE}..${HEAD}`,
    },
  );
});

await test('a push diffs before..after', () => {
  assert.deepEqual(diffRange({ event: 'push', baseSha: BASE, headSha: HEAD }), {
    range: `${BASE}..${HEAD}`,
  });
});

await test('an unresolvable base fails open', () => {
  for (const baseSha of [NULL, undefined, 'not-a-sha'])
    assert.equal(
      diffRange({ event: 'push', baseSha, headSha: HEAD }).fallback !==
        undefined,
      true,
    );
  assert.equal(
    diffRange({ event: 'pull_request', baseSha: BASE, headSha: undefined })
      .fallback !== undefined,
    true,
  );
});

await test('a manual run fails open', () => {
  assert.ok(
    diffRange({ event: 'workflow_dispatch', baseSha: BASE, headSha: HEAD })
      .fallback !== undefined,
  );
});

await test('a git failure fails open', () => {
  const { jobs, fallback } = planCiJobs({
    event: 'push',
    baseSha: BASE,
    headSha: HEAD,
    git: () => {
      throw new Error('not a git repository');
    },
  });
  assert.match(String(fallback), /not a git repository/);
  for (const job of CI_JOBS) assert.equal(jobs[job], true, job);
});

await test('a push to main never skips the image boot', () => {
  const { jobs } = planCiJobs({
    event: 'push',
    baseSha: BASE,
    headSha: HEAD,
    git: () => 'docs/adr/0001-example.md',
  });
  assert.equal(jobs.image, true);
});

/** @param {string} event @param {string} path */
function planMarkdownChange(event, path) {
  return planCiJobs({ event, baseSha: BASE, headSha: HEAD, git: () => path });
}

await test('push and PR select the unit lane for Markdown consumed by unit specs', () => {
  const patterns = pushPathPatterns(WORKFLOW);
  const markdown = patterns.filter(
    (pattern) => !pattern.startsWith('!') && pattern.endsWith('.md'),
  );
  // The release, duplication register, and marker ledger checks run in static.
  const staticOnly = [
    'CHANGELOG.md',
    'docs/agents/duplication-register.md',
    'docs/agents/marker-ledger.md',
  ];

  for (const path of [GUIDE, 'docs/local-demo.md', ...staticOnly])
    assert.ok(
      markdown.includes(path),
      `${path} is missing from the push allowlist`,
    );
  assert.equal(pushRunsCi([PLAIN_DOC], patterns), false);
  for (const path of markdown) assert.ok(pushRunsCi([path], patterns), path);

  for (const event of ['push', 'pull_request']) {
    for (const path of [...markdown, PLAIN_DOC]) {
      const { jobs, fallback } = planMarkdownChange(event, path);
      assert.equal(fallback, undefined, `${event}: ${path}`);
      assert.deepEqual(
        Object.entries(jobs)
          .filter(([, selected]) => selected)
          .map(([job]) => job),
        [
          'static',
          ...(path === PLAIN_DOC || staticOnly.includes(path) ? [] : ['test']),
          ...(event === 'push' || path === 'ops/vault/README.md'
            ? ['image']
            : []),
        ],
        `${event}: ${path}`,
      );
    }
  }
});

await test('the CI aggregate requires success from the selected unit lane', () => {
  const gate = WORKFLOW.slice(WORKFLOW.indexOf('\n  ci:'));
  const run = gate.match(/^        run: \|\n((?: {10}[^\n]*\n|\n)+)/m)?.[1];
  assert.notEqual(run, undefined, 'the aggregate Bash step must exist');
  const input = (run ?? '').replace(/^ {10}/gm, '');

  const cases = /** @type {const} */ ([
    [GUIDE, 'success', 0],
    [GUIDE, 'failure', 1],
    [GUIDE, 'cancelled', 1],
    [GUIDE, 'skipped', 1],
    [PLAIN_DOC, 'skipped', 0],
    [PLAIN_DOC, 'failure', 1],
  ]);
  const lanes = /** @type {const} */ ([
    ['TEST_RESULT', 'test'],
    ['UNIT_COVERAGE_RESULT', 'unit-coverage'],
  ]);
  for (const [
    path,
    unitResult,
    expectedStatus,
    variable,
    lane,
  ] of cases.flatMap((row) =>
    lanes.map((names) => /** @type {const} */ ([...row, ...names])),
  )) {
    const { jobs } = planMarkdownChange('pull_request', path);
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...process.env,
      AFFECTED_JOBS_RESULT: 'success',
      SECRET_SCAN_RESULT: 'success',
      SHELL_SPECS_RESULT: 'success',
      DEV_RESTART_BUDGET_RESULT: 'success',
      CUSTOMER_WEB_CONTRACT_RESULT: 'success',
      RUN_MUTATION_CHANGED: 'false',
      MUTATION_CHANGED_RESULT: 'skipped',
      RUN_UNIT_REPEATABILITY: 'false',
      UNIT_REPEATABILITY_RESULT: 'skipped',
      PUBLISH_IMAGE_RESULT: 'skipped',
      API_COMPATIBILITY_RELEASE_RESULT: 'skipped',
      RUN_OUTBOX_EVALUATION: 'false',
      OUTBOX_EVALUATION_RESULT: 'skipped',
      EVENT_NAME: 'pull_request',
    };
    for (const job of CI_JOBS) {
      const key = job.toUpperCase().replace('-', '_');
      env[`AFFECTED_${key}`] = String(jobs[job]);
      env[`${key}_RESULT`] = jobs[job] ? 'success' : 'skipped';
    }
    env.UNIT_COVERAGE_RESULT = env.TEST_RESULT;
    env[variable] = unitResult;

    const result = spawnSync(bashExecutable(), ['-e', '-o', 'pipefail'], {
      input,
      env,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(
      result.status,
      expectedStatus,
      `${path}: ${lane} ${unitResult}\n${result.stderr}`,
    );
    if (expectedStatus !== 0)
      assert.match(
        result.stdout,
        new RegExp(`lane ${lane} finished ${unitResult}`),
      );
  }
});

await test('the CI aggregate requires mutation success on pull requests only', () => {
  const gate = WORKFLOW.slice(WORKFLOW.indexOf('\n  ci:'));
  const run = gate.match(/^        run: \|\n((?: {10}[^\n]*\n|\n)+)/m)?.[1];
  assert.notEqual(run, undefined);
  const input = (run ?? '').replace(/^ {10}/gm, '');
  /** @type {readonly [string, string, number][]} */
  const cases = [
    ['pull_request', 'success', 0],
    ['pull_request', 'failure', 1],
    ['push', 'skipped', 0],
    ['push', 'failure', 1],
  ];
  for (const [event, mutationResult, expectedStatus] of cases) {
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...process.env,
      AFFECTED_JOBS_RESULT: 'success',
      SECRET_SCAN_RESULT: 'success',
      SHELL_SPECS_RESULT: 'success',
      DEV_RESTART_BUDGET_RESULT: 'success',
      CUSTOMER_WEB_CONTRACT_RESULT: 'success',
      UNIT_COVERAGE_RESULT: 'success',
      RUN_MUTATION_CHANGED: String(event === 'pull_request'),
      MUTATION_CHANGED_RESULT: mutationResult,
      RUN_UNIT_REPEATABILITY: 'false',
      UNIT_REPEATABILITY_RESULT: 'skipped',
      PUBLISH_IMAGE_RESULT: 'skipped',
      API_COMPATIBILITY_RELEASE_RESULT: 'skipped',
      RUN_OUTBOX_EVALUATION: 'false',
      OUTBOX_EVALUATION_RESULT: 'skipped',
      EVENT_NAME: event,
      REF: event === 'push' ? 'refs/heads/topic' : 'refs/pull/1/merge',
    };
    for (const job of CI_JOBS) {
      const key = job.toUpperCase().replace('-', '_');
      env[`AFFECTED_${key}`] = 'true';
      env[`${key}_RESULT`] = 'success';
    }
    const result = spawnSync(bashExecutable(), ['-e', '-o', 'pipefail'], {
      input,
      env,
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(
      result.status,
      expectedStatus,
      `${event} ${mutationResult}: ${result.stderr}`,
    );
  }
});

await test('the CI aggregate requires release compatibility on main and a skip on other events', () => {
  const gate = WORKFLOW.slice(WORKFLOW.indexOf('\n  ci:'));
  const run = gate.match(/^        run: \|\n((?: {10}[^\n]*\n|\n)+)/m)?.[1];
  assert.notEqual(run, undefined);
  const input = (run ?? '').replace(/^ {10}/gm, '');
  for (const [event, ref] of [
    ['push', 'refs/heads/main'],
    ['push', 'refs/heads/topic'],
    ['pull_request', 'refs/pull/1/merge'],
    ['workflow_dispatch', 'refs/heads/main'],
  ]) {
    for (const laneResult of ['success', 'failure', 'cancelled', 'skipped']) {
      const releaseRequired = event === 'push' && ref === 'refs/heads/main';
      /** @type {NodeJS.ProcessEnv} */
      const env = {
        ...process.env,
        AFFECTED_JOBS_RESULT: 'success',
        SECRET_SCAN_RESULT: 'success',
        SHELL_SPECS_RESULT: 'success',
        DEV_RESTART_BUDGET_RESULT: 'success',
        CUSTOMER_WEB_CONTRACT_RESULT: 'success',
        UNIT_COVERAGE_RESULT: 'success',
        RUN_MUTATION_CHANGED: 'false',
        MUTATION_CHANGED_RESULT: 'skipped',
        RUN_UNIT_REPEATABILITY: 'false',
        UNIT_REPEATABILITY_RESULT: 'skipped',
        PUBLISH_IMAGE_RESULT: releaseRequired ? 'success' : 'skipped',
        API_COMPATIBILITY_RELEASE_RESULT: laneResult,
        RUN_OUTBOX_EVALUATION: 'false',
        OUTBOX_EVALUATION_RESULT: 'skipped',
        EVENT_NAME: event,
        REF: ref,
      };
      for (const job of CI_JOBS) {
        const key = job.toUpperCase().replace('-', '_');
        env[`AFFECTED_${key}`] = 'true';
        env[`${key}_RESULT`] = 'success';
      }
      const result = spawnSync(bashExecutable(), ['-e', '-o', 'pipefail'], {
        input,
        env,
        encoding: 'utf8',
      });
      assert.ifError(result.error);
      assert.equal(
        result.status,
        laneResult === (releaseRequired ? 'success' : 'skipped') ? 0 : 1,
        `${event} ${ref} ${laneResult}: ${result.stderr}`,
      );
    }
  }
});

await test('the workflow applies the plan through its outputs', () => {
  assert.match(
    WORKFLOW,
    /affected-jobs\.mjs/,
    'the jobs must read the tested plan',
  );

  // Only an exact `false` skips a lane: `==` on the string is the comparison
  // GitHub evaluates, and any other value leaves the job running.
  assert.match(
    WORKFLOW,
    /^  test:\n(?: {4}.*\n)*? {4}if: \$\{\{ needs\.affected-jobs\.outputs\.test != 'false' \}\}$/m,
    'the unit job must skip on exactly false',
  );

  // The required gate is never skipped.
  const gate = WORKFLOW.slice(WORKFLOW.indexOf('\n  ci:'));
  assert.match(gate, /if: \$\{\{ always\(\) \}\}/);
  // It reads the detector's answer to tell a skipped lane from a failed one,
  // but its own condition is never the detector's output.
  assert.doesNotMatch(
    gate,
    /^ {4}if: .*affected-jobs\.outputs/m,
    'the CI gate must always run',
  );

  // The gate tells a skipped lane from a failed one by reading the detector's
  // answer back, so every lane it checks needs that answer in its environment.
  for (const name of [
    'STATIC',
    'TEST',
    'BUILD',
    'AUDIT',
    'DATABASE',
    'TENANT_ISOLATION',
    'COVERAGE',
    'IMAGE',
  ])
    assert.match(
      gate,
      new RegExp(`AFFECTED_${name}:`),
      `the gate reads AFFECTED_${name} without receiving it`,
    );
});

await test('the unit coverage job follows the unit lane and the gate requires it', () => {
  const start = WORKFLOW.indexOf('\n  unit-coverage:');
  const job = WORKFLOW.slice(
    start,
    WORKFLOW.indexOf('\n  unit-repeatability:', start),
  );
  assert.ok(start !== -1, 'the unit coverage job is missing');
  assert.match(
    job,
    /^ {4}if: \$\{\{ needs\.affected-jobs\.outputs\.test != 'false' \}\}$/m,
  );
  const buildAt = job.indexOf('run: bun run build');
  assert.ok(
    buildAt !== -1 && buildAt < job.indexOf('run: bun run coverage:unit'),
    'the startup probes need the build under Jest too (#2341)',
  );

  const merged = WORKFLOW.slice(
    WORKFLOW.indexOf('\n  coverage:'),
    WORKFLOW.indexOf('name: Download the unit lane coverage report'),
  );
  assert.match(merged, /^ {6}- unit-coverage$/m);
  assert.match(merged, /needs\.unit-coverage\.result == 'success'/);

  const gate = WORKFLOW.slice(WORKFLOW.indexOf('\n  ci:'));
  assert.match(gate, /^ {6}- unit-coverage$/m);
  assert.match(
    gate,
    /require_lane "\$UNIT_COVERAGE_RESULT" "\$AFFECTED_TEST" unit-coverage/,
  );
});

await test('the unit job builds before running tests so startup probes execute (#2341)', () => {
  const testJobStart = WORKFLOW.indexOf('\n  test:');
  const testJob = WORKFLOW.slice(
    testJobStart,
    WORKFLOW.indexOf('\n  unit-coverage:', testJobStart),
  );
  const buildAt = testJob.indexOf('run: bun run build');
  const testsAt = testJob.indexOf('flaky-tests/run.mjs');

  assert.ok(buildAt !== -1, 'the unit job must build the application');
  assert.ok(
    testsAt !== -1 && buildAt < testsAt,
    'the build must run before the unit tests',
  );
});
