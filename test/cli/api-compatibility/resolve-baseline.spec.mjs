import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { resolveBaseline } from '../../../scripts/ci/api-compatibility/resolve-baseline.mjs';
import { bashExecutable } from '../../support/runtime/bash.ts';

const PRODUCTION = 'a'.repeat(40);
const SANDBOX = 'b'.repeat(40);
const UNDEPLOYED = 'c'.repeat(40);
const WORKFLOW = readFileSync('.github/workflows/ci.yml', 'utf8').replaceAll(
  '\r\n',
  '\n',
);
const SELECTOR = resolve('scripts/ci/api-compatibility/resolve-baseline.mjs');

/** @param {import('node:test').TestContext} t */
function scratch(t) {
  mkdirSync('temp', { recursive: true });
  const root = mkdtempSync(resolve('temp/api-baseline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** @param {string} name */
function job(name) {
  const block = WORKFLOW.split(`\n  ${name}:\n`)[1];
  assert.ok(block, `Missing ${name} job`);
  return block.split(/\n  [a-z][\w-]*:\n/)[0];
}

/** @param {string} block @param {string} name */
function stepRun(block, name) {
  const step = block
    .split(`      - name: ${name}\n`)[1]
    ?.split('\n      - name:')[0];
  const run = step?.match(/        run: \|\n([\s\S]*)/)?.[1];
  assert.ok(run !== undefined, `Missing ${name} script`);
  return run.replace(/^ {10}/gm, '');
}

void test('the release job consumes only active host revisions on pushes to main', () => {
  const release = job('api-compatibility-release');
  assert.match(
    release,
    /if: github.event_name == 'push' && github.ref == 'refs\/heads\/main'/,
  );
  assert.match(release, /needs: resolve-active-release/);
  assert.match(release, /name: active-release-revisions/);
  assert.match(release, /vars.AIHUB_API_COMPAT_BOOTSTRAP/);
  assert.match(
    release,
    /resolve-baseline.mjs "\$RUNNER_TEMP\/active-release.txt" "\$AIHUB_API_COMPAT_BOOTSTRAP"/,
  );
  assert.match(release, /ref: \$\{\{ steps.base.outputs.sha \}\}/);
  assert.match(release, /path: base-contract/);
  assert.match(release, /run: bun run test:api-compatibility/);
  assert.match(
    release,
    /if: steps.base.outputs.bootstrap != 'true'\n        run: bun run check:api-compatibility -- --released-baseline base-contract \. CHANGELOG.md/,
  );
  // A pull request still moves the contract by exactly one version.
  assert.doesNotMatch(job('static'), /--released-baseline/);
  assert.equal(
    stepRun(release, 'Install oasdiff'),
    stepRun(job('static'), 'Install oasdiff'),
  );
  assert.doesNotMatch(job('resolve-active-release'), /\n    needs:/);
  assert.match(job('ci'), /- api-compatibility-release/);
  assert.match(
    job('ci'),
    /API_COMPATIBILITY_RELEASE_RESULT: \$\{\{ needs.api-compatibility-release.result \}\}/,
  );
});

void test('a green superseded CD with all cutovers skipped cannot replace the host baseline', () => {
  const cd = {
    conclusion: 'success',
    headSha: UNDEPLOYED,
    productionCutover: 'skipped',
    sandboxCutover: 'skipped',
  };
  const baseline = resolveBaseline(`${PRODUCTION}\n${SANDBOX}\n`, 'false');

  assert.equal(cd.conclusion, 'success');
  assert.equal(cd.productionCutover, 'skipped');
  assert.equal(cd.sandboxCutover, 'skipped');
  assert.deepEqual(baseline, {
    sha: PRODUCTION,
    provenance: `baseline: production ${PRODUCTION} (sandbox ${SANDBOX}) from active host state`,
  });
  assert.notEqual(baseline.sha, cd.headSha);
});

void test('a red CD that advanced Production and rolled back Sandbox uses the new Production SHA', () => {
  const cd = {
    conclusion: 'failure',
    headSha: PRODUCTION,
    previousSuccessfulSha: SANDBOX,
    productionCutover: 'success',
    sandboxCutover: 'rolled-back',
  };
  const baseline = resolveBaseline(
    `${cd.headSha}\n${cd.previousSuccessfulSha}\n`,
    '',
  );

  assert.equal(cd.conclusion, 'failure');
  assert.equal(cd.productionCutover, 'success');
  assert.equal(cd.sandboxCutover, 'rolled-back');
  assert.equal(baseline.sha, cd.headSha);
  assert.notEqual(baseline.sha, cd.previousSuccessfulSha);
});

void test('a real Production SHA ignores bootstrap and reports disabled Sandbox', () => {
  assert.deepEqual(resolveBaseline(`${PRODUCTION}\ndisabled\n`, 'true'), {
    sha: PRODUCTION,
    provenance: `baseline: production ${PRODUCTION} (sandbox disabled) from active host state`,
  });
});

void test('unknown Production fails unless bootstrap is explicitly true', () => {
  for (const flag of ['', 'false', 'TRUE', '1']) {
    assert.throws(
      () => resolveBaseline('unknown\ndisabled\n', flag),
      /bootstrap/i,
    );
  }
  assert.deepEqual(resolveBaseline('unknown\ndisabled\n', 'true'), {
    bootstrap: true,
    provenance: 'baseline: bootstrap (no active Production revision)',
  });
});

void test('bootstrap cannot hide malformed, missing, or unavailable artifact values', () => {
  for (const content of [
    '',
    `${PRODUCTION}\n`,
    `${PRODUCTION}\ndisabled\nextra\n`,
    `${PRODUCTION}\ndisabled\n\n`,
    `unavailable\ndisabled\n`,
    `unknown\nunavailable\n`,
    `unknown\nunknown\n`,
    `${'0'.repeat(40)}\ndisabled\n`,
    `${PRODUCTION.slice(1)}\ndisabled\n`,
    ` ${PRODUCTION}\ndisabled\n`,
  ]) {
    assert.throws(() => resolveBaseline(content, 'true'), /artifact/i, content);
  }
});

void test('the selector CLI writes provenance to the log and step summary and returns checkout outputs', (t) => {
  const root = scratch(t);
  const artifact = join(root, 'active-release.txt');
  const summary = join(root, 'summary');
  const output = join(root, 'output');
  for (const production of [PRODUCTION, 'unknown']) {
    writeFileSync(artifact, `${production}\ndisabled\n`);
    writeFileSync(summary, '');
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [SELECTOR, artifact, 'true'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(summary, 'utf8'), result.stdout);
    assert.match(result.stdout, /^baseline: /);
    assert.match(
      readFileSync(output, 'utf8'),
      production === 'unknown'
        ? /bootstrap=true/
        : new RegExp(`sha=${PRODUCTION}`),
    );
  }
  rmSync(artifact);
  const missing = spawnSync(process.execPath, [SELECTOR, artifact, 'true'], {
    encoding: 'utf8',
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ENOENT/);
});

void test('the host reader distinguishes a reported unknown slot from SSH or revision failures', (t) => {
  const root = scratch(t);
  const read = stepRun(
    job('resolve-active-release'),
    'Read active tier revisions',
  );
  const states = [
    [
      `production active_slot=a sha=${PRODUCTION} service=api_a\nsandbox disabled`,
      0,
      PRODUCTION,
    ],
    [
      'production active_slot=unknown sha=unavailable\nsandbox disabled',
      0,
      'unknown',
    ],
    [
      'production active_slot=a sha=unavailable service=api_a\nsandbox disabled',
      0,
      undefined,
    ],
    [
      'production active_slot=unknown sha=unavailable\nsandbox disabled',
      1,
      undefined,
    ],
    ['sandbox disabled', 0, undefined],
  ];
  for (const [state, status, expected] of states) {
    const artifact = join(root, 'active-release.txt');
    rmSync(artifact, { force: true });
    const result = spawnSync(bashExecutable(), ['-e', '-o', 'pipefail'], {
      input: `ssh() { printf '%s\\n' "$HOST_STATE"; return "$HOST_STATUS"; }\nsleep() { :; }\n${read}`,
      encoding: 'utf8',
      env: {
        ...process.env,
        RUNNER_TEMP: root.replaceAll('\\', '/'),
        VPS_APP_DIR: '/app',
        AIHUB_SSH_CONFIG: '/unused',
        HOST_STATE: String(state),
        HOST_STATUS: String(status),
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected === undefined ? 1 : 0, result.stderr);
    assert.equal(existsSync(artifact), expected !== undefined);
    if (expected !== undefined)
      assert.equal(readFileSync(artifact, 'utf8'), `${expected}\ndisabled\n`);
  }
});

void test('the image lane still rejects unknown Production before selecting its N-1 revisions', (t) => {
  const root = scratch(t);
  writeFileSync(join(root, 'active-release.txt'), 'unknown\ndisabled\n');
  const result = spawnSync(bashExecutable(), ['-e', '-o', 'pipefail'], {
    input: stepRun(job('image'), 'Select active per-tier release revisions'),
    encoding: 'utf8',
    env: {
      ...process.env,
      RUNNER_TEMP: root.replaceAll('\\', '/'),
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /artifact must contain the Production SHA/);
});

void test('an inherited incompatible change is exposed by the deployed baseline but not the preceding push', (t) => {
  const root = scratch(t);
  const deployed = {
    openapi: '3.1.0',
    info: { title: 'Fixture', version: '1.0.0' },
    paths: {
      '/v1/items': { get: { responses: { 200: { description: 'Items' } } } },
      '/v1/legacy': { get: { responses: { 200: { description: 'Legacy' } } } },
    },
  };
  const candidate = structuredClone(deployed);
  delete candidate.paths['/v1/legacy'];
  for (const name of [PRODUCTION, UNDEPLOYED, 'candidate']) {
    const document = name === PRODUCTION ? deployed : candidate;
    const repository = join(root, name);
    mkdirSync(join(repository, 'openapi'), { recursive: true });
    writeFileSync(join(repository, 'openapi.json'), JSON.stringify(document));
    writeFileSync(
      join(repository, 'openapi/v1.json'),
      JSON.stringify(document),
    );
    writeFileSync(
      join(repository, 'openapi/majors.json'),
      JSON.stringify([
        {
          major: 1,
          contractVersion: '1.0.0',
          status: 'supported',
          releasedAt: '2026-01-01T00:00:00.000Z',
        },
      ]),
    );
  }
  const changelog = join(root, 'candidate/CHANGELOG.md');
  writeFileSync(changelog, '# Changelog\n\n## [1.0.0]\n');
  const baseline = resolveBaseline(`${PRODUCTION}\ndisabled\n`, 'false');
  for (const [sha, expected] of [
    [baseline.sha, 1],
    [UNDEPLOYED, 0],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        resolve('scripts/ci/api-compatibility/check-release.mjs'),
        join(root, String(sha)),
        join(root, 'candidate'),
        changelog,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, expected, result.stderr);
    if (expected === 1)
      assert.match(result.stderr, /Breaking changes.*supported \/v1/s);
    else assert.match(result.stdout, /Public API release contract passed/);
  }
});
