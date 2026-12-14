import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import {
  buildStagedCommandEnv,
  parseStagedPaths,
  runStagedChecks,
} from './check-staged.mjs';

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

function expectedStrippedEnv() {
  const envFile = join(repositoryRoot, '.env');
  const localKeys = existsSync(envFile)
    ? Object.keys(parseEnv(readFileSync(envFile, 'utf8'))).filter(
        (key) => key !== 'PATH',
      )
    : [];
  return Object.fromEntries(
    [...new Set(['REDIS_URL', 'DATABASE_URL', ...localKeys])].map((key) => [
      key,
      undefined,
    ]),
  );
}

await test('parses staged paths as NUL-delimited names', () => {
  assert.deepEqual(
    parseStagedPaths('src/a.ts\0docs/a guide.md\0test/line\nbreak.spec.mjs\0'),
    ['src/a.ts', 'docs/a guide.md', 'test/line\nbreak.spec.mjs'],
  );
});

await test('checks only staged source files and finds their related Jest tests', () => {
  /** @type {Parameters<import('./check-staged.mjs').CommandRunner>[]} */
  const calls = [];
  const exitCode = runStagedChecks({
    stagedFiles: [
      'README.md',
      'src/feature.ts',
      'scripts/checks/example.mjs',
      'test/feature.spec.ts',
    ],
    runCommand: (command, args, options) => {
      calls.push([command, args, options]);
      return 0;
    },
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(calls, [
    [
      process.execPath,
      [
        'lint',
        '--no-script',
        '--type-aware',
        '--threads=1',
        '--format=unix',
        '--tsconfig',
        'tsconfig.json',
        'src/feature.ts',
        'test/feature.spec.ts',
      ],
      undefined,
    ],
    [
      process.execPath,
      [
        'lint',
        '--no-script',
        '--type-aware',
        '--threads=1',
        '--format=unix',
        '--rule',
        'typescript/no-unsafe-assignment: off',
        '--rule',
        'typescript/no-unsafe-member-access: off',
        '--rule',
        'typescript/no-unsafe-call: off',
        '--rule',
        'typescript/no-unsafe-return: off',
        '--rule',
        'typescript/no-unsafe-argument: off',
        '--rule',
        'typescript/strict-boolean-expressions: off',
        'scripts/checks/example.mjs',
      ],
      undefined,
    ],
    [
      process.execPath,
      [
        'x',
        'jest',
        '--findRelatedTests',
        '--coverage=false',
        '--passWithNoTests',
        '--runInBand',
        'src/feature.ts',
        'scripts/checks/example.mjs',
        'test/feature.spec.ts',
      ],
      { env: expectedStrippedEnv() },
    ],
  ]);
});

await test('staged documentation skips source lint and Jest', () => {
  /** @type {Parameters<import('./check-staged.mjs').CommandRunner>[]} */
  const calls = [];
  const exitCode = runStagedChecks({
    stagedFiles: ['README.md', 'docs/guide.yaml'],
    runCommand: (command, args) => {
      calls.push([command, args]);
      return 0;
    },
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(calls, []);
});

await test('an empty staged set runs no commands', () => {
  /** @type {Parameters<import('./check-staged.mjs').CommandRunner>[]} */
  const calls = [];
  const exitCode = runStagedChecks({
    stagedFiles: [],
    runCommand: (...args) => calls.push(args),
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(calls, []);
});

await test('stops after the first failing staged check', () => {
  /** @type {Parameters<import('./check-staged.mjs').CommandRunner>[]} */
  const calls = [];
  const exitCode = runStagedChecks({
    stagedFiles: ['src/feature.ts'],
    runCommand: (command, args) => {
      calls.push([command, args]);
      return calls.length === 1 ? 1 : 0;
    },
  });

  assert.equal(exitCode, 1);
  assert.deepEqual(calls, [
    [
      process.execPath,
      [
        'lint',
        '--no-script',
        '--type-aware',
        '--threads=1',
        '--format=unix',
        '--tsconfig',
        'tsconfig.json',
        'src/feature.ts',
      ],
    ],
  ]);
});

await test('spawns Jest with connection strings and local .env keys stripped (#1894)', () => {
  /** @type {{ env?: Record<string, string | undefined> } | undefined} */
  let jestOptions;
  runStagedChecks({
    stagedFiles: ['src/feature.ts'],
    runCommand: (_cmd, args, options) => {
      if (args[1] === 'jest') jestOptions = options;
      return 0;
    },
  });

  assert.ok(jestOptions, 'Jest should be spawned with options');
  assert.deepEqual(jestOptions.env, expectedStrippedEnv());
});

await test('staged JavaScript fixture fails type-aware rules beyond floating promises (#2257)', () => {
  const tempRoot = join(repositoryRoot, 'temp');
  mkdirSync(tempRoot, { recursive: true });
  const fixtureRoot = mkdtempSync(join(tempRoot, 'staged-check-'));
  try {
    const fixtureFile = join(fixtureRoot, 'fixture.mjs');
    writeFileSync(
      fixtureFile,
      [
        'async function work() { return 1; }',
        "if (work()) { console.log('checked'); }",
        'await 42;',
        '',
      ].join('\n'),
    );
    const fixturePath = relative(repositoryRoot, fixtureFile)
      .split(sep)
      .join('/');
    /** @type {string[]} */
    const outputs = [];
    let calls = 0;
    const exitCode = runStagedChecks({
      stagedFiles: [fixturePath],
      runCommand: (_command, args, options) => {
        calls += 1;
        const result = spawnSync('bun', args, {
          cwd: repositoryRoot,
          env: buildStagedCommandEnv(options),
          encoding: 'utf8',
        });
        outputs.push(`${result.stdout}\n${result.stderr}`);
        return result.status ?? 1;
      },
    });

    assert.equal(calls, 1, 'lint failure must stop before the Jest lane');
    assert.equal(exitCode, 1);
    assert.match(outputs[0], /typescript\(no-misused-promises\)/);
    assert.match(outputs[0], /typescript\(await-thenable\)/);
    assert.doesNotMatch(outputs[0], /no-floating-promises/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
    if (readdirSync(tempRoot).length === 0) {
      rmdirSync(tempRoot);
    }
  }
});

await test('buildStagedCommandEnv deletes keys set to undefined (#1894)', () => {
  const customEnv = buildStagedCommandEnv({
    env: {
      REDIS_URL: undefined,
      DATABASE_URL: undefined,
      TEST_STAGED_KEY: 'preserved',
    },
  });

  assert.equal(customEnv['REDIS_URL'], undefined);
  assert.equal(customEnv['DATABASE_URL'], undefined);
  assert.equal(customEnv['TEST_STAGED_KEY'], 'preserved');
  assert.equal(customEnv['GOMAXPROCS'], '1');
});
