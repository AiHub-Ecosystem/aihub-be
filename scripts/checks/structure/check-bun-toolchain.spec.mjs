import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACTION_PATH,
  findBunToolchainViolations,
  readToolchainInput,
} from './check-bun-toolchain.mjs';

// Independent literals, taken from the npm registry metadata and the binary of
// the pinned release (ADR-0230). The check carries its own record; these are
// the second source that record and the committed sites must agree with.
const VERSION = '1.4.5-canary.20261204.1';
const PACKAGE_SPEC = `@oven/bun-linux-x64@${VERSION}+39b4945`;
const REVISION = '1.4.6-canary.1+97931a5cd';
const SHA512 =
  'ae2a337d2e68ad46194e4877c944cb356c6e293eb0ff899c5a2083461d326e513c6a57c6f07bd875dcf7aa3f63a01d300764fa407654b6874aadb8cb83c7e490';

const repository = readToolchainInput();

/** @param {string} path */
function contentOf(path) {
  const file = repository.files.find((entry) => entry.path === path);
  assert.ok(file, `${path} must be read by the check`);
  return file.content;
}

/**
 * The repository input with one file replaced or added.
 * @param {string} path
 * @param {string} content
 */
function withFile(path, content) {
  return {
    packageManager: repository.packageManager,
    files: [
      ...repository.files.filter((entry) => entry.path !== path),
      { path, content },
    ],
  };
}

await test('the committed sites carry the pin and pass', () => {
  assert.equal(repository.packageManager, `bun@${VERSION}`);
  for (const path of [ACTION_PATH, 'Dockerfile']) {
    for (const literal of [PACKAGE_SPEC, SHA512, REVISION]) {
      assert.ok(contentOf(path).includes(literal), `${path} lacks ${literal}`);
    }
  }
  assert.deepEqual(findBunToolchainViolations(repository), []);
});

await test('flags a packageManager that drifted from the record', () => {
  const violations = findBunToolchainViolations({
    ...repository,
    packageManager: 'bun@9.9.9',
  });
  assert.match(violations.join('\n'), /package\.json/);
});

await test('flags any edit to the verified acquisition steps', () => {
  /** @type {[string, string, string][]} */
  const edits = [
    ['digest', SHA512, '0'.repeat(128)],
    ['version', PACKAGE_SPEC, '@oven/bun-linux-x64@1.0.0'],
    ['verification ignored', 'sha512sum -c -', 'sha512sum -c - || true'],
    ['verification removed', 'sha512sum -c -', 'cat'],
    ['resolved version', REVISION, '1.0.0'],
    ['registry', 'npm pack ', 'npm pack --registry=https://example.invalid '],
  ];
  for (const path of [ACTION_PATH, 'Dockerfile']) {
    for (const [name, from, to] of edits) {
      const original = contentOf(path);
      const edited = original.replace(from, to);
      assert.notEqual(edited, original, `${path}: ${name} edit did not apply`);
      const violations = findBunToolchainViolations(withFile(path, edited));
      assert.ok(violations.length > 0, `${path}: ${name} was accepted`);
    }
  }
});

await test('flags a missing action and a Dockerfile without the block', () => {
  const withoutAction = findBunToolchainViolations({
    ...repository,
    files: repository.files.filter((entry) => entry.path !== ACTION_PATH),
  });
  assert.match(withoutAction.join('\n'), /install-bun/);
  const bare = findBunToolchainViolations(
    withFile('Dockerfile', 'FROM node:22 AS base\n'),
  );
  assert.match(bare.join('\n'), /^Dockerfile/m);
});

await test('flags other ways of acquiring Bun', () => {
  const commands = [
    `npm install --global bun@${VERSION}`,
    'npm i -g "bun"',
    'npm add --global bun',
    'npm install \\\n  --global bun',
    'yarn global add bun',
    'npx --yes bun --version',
    'curl -fsSL https://bun.com/install | bash',
    'curl -LO https://github.com/oven-sh/bun/releases/latest/download/bun.zip',
    'COPY --from=oven/bun /usr/local/bin/bun /bin/bun',
    'npm pack @oven/bun-linux-aarch64',
    'curl -o /usr/local/bin/bun https://example.invalid/b',
    'uses: oven-sh/setup-bun@v2',
  ];
  const paths = [
    '.github/workflows/new.yaml',
    '.github/actions/other/action.yml',
    'Dockerfile',
  ];
  for (const path of paths) {
    const base = path === 'Dockerfile' ? contentOf(path) : 'run: |';
    for (const command of commands) {
      const violations = findBunToolchainViolations(
        withFile(path, `${base}\nRUN ${command}\n`),
      );
      assert.ok(violations.length > 0, `${path}: accepted ${command}`);
    }
  }
});

await test('accepts ordinary Bun usage around the verified sites', () => {
  const violations = findBunToolchainViolations(
    withFile(
      '.github/workflows/new.yml',
      [
        'uses: ./.github/actions/install-bun',
        'path: ~/.bun/install/cache',
        "key: bun-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
        'run: bun install --frozen-lockfile && bunx tsx gate.ts',
        '# npm install --global bun@1.0.0 was the old way',
      ].join('\n'),
    ),
  );
  assert.deepEqual(violations, []);
});
