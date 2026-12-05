import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { findBunToolchainViolations } from './check-bun-toolchain.mjs';

// Independent literals, taken from the npm registry metadata for the pinned
// release (ADR-0230). The check under test carries its own record; these
// literals are the second source the record must agree with.
const VERSION = '1.4.5-canary.20261204.1';
const PACKAGE_SPEC = `@oven/bun-linux-x64@${VERSION}+39b4945`;
const TARBALL = `oven-bun-linux-x64-${VERSION}.tgz`;
const SHA512 =
  'ae2a337d2e68ad46194e4877c944cb356c6e293eb0ff899c5a2083461d326e513c6a57c6f07bd875dcf7aa3f63a01d300764fa407654b6874aadb8cb83c7e490';

const validSite = [
  `npm pack --pack-destination "/tmp" ${PACKAGE_SPEC}`,
  `echo "${SHA512}  /tmp/${TARBALL}" | sha512sum -c -`,
].join('\n');

/**
 * @param {{path: string, content: string}[]} files
 * @param {string} [packageManager]
 */
const inputOf = (files, packageManager = `bun@${VERSION}`) => ({
  packageManager,
  files,
});

await test('accepts the pinned version and digest at every site', () => {
  assert.deepEqual(
    findBunToolchainViolations(
      inputOf([
        { path: 'Dockerfile', content: validSite },
        { path: '.github/workflows/ci.yml', content: validSite },
      ]),
    ),
    [],
  );
});

await test('flags a packageManager that drifted from the record', () => {
  const violations = findBunToolchainViolations(
    inputOf([{ path: 'Dockerfile', content: validSite }], 'bun@9.9.9'),
  );
  assert.equal(violations.length, 1);
  assert.match(violations[0], /package\.json/);
});

await test('flags a stale bun version in a workflow', () => {
  const violations = findBunToolchainViolations(
    inputOf([
      {
        path: '.github/workflows/ci.yml',
        content: 'run: npm install --global bun@1.4.4-canary.20261109.1\n',
      },
    ]),
  );
  assert.ok(
    violations.some((violation) =>
      violation.includes('1.4.4-canary.20261109.1'),
    ),
    violations.join('\n'),
  );
});

await test('flags a digest that drifted from the record', () => {
  const wrongDigest = '0'.repeat(128);
  const violations = findBunToolchainViolations(
    inputOf([
      {
        path: 'Dockerfile',
        content: validSite.replace(SHA512, wrongDigest),
      },
    ]),
  );
  assert.ok(violations.length >= 1, violations.join('\n'));
  assert.match(violations.join('\n'), /digest|sha512/i);
});

await test('flags an acquisition site with no recorded digest beside it', () => {
  const violations = findBunToolchainViolations(
    inputOf([
      {
        path: '.github/workflows/ci.yml',
        content: `npm pack ${PACKAGE_SPEC}\n`,
      },
    ]),
  );
  assert.ok(violations.length >= 1, violations.join('\n'));
});

await test('flags the legacy unreviewed npm install fallback', () => {
  const violations = findBunToolchainViolations(
    inputOf([
      {
        path: '.github/workflows/ci.yml',
        content: `run: npm install --global bun@${VERSION}\n`,
      },
    ]),
  );
  assert.ok(
    violations.some((violation) => /npm install/.test(violation)),
    violations.join('\n'),
  );
});

await test('flags the short npm install spellings', () => {
  for (const command of ['npm i -g bun', 'npm add --global bun']) {
    const violations = findBunToolchainViolations(
      inputOf([
        {
          path: '.github/workflows/ci.yml',
          content: `run: ${command}@${VERSION}\n`,
        },
      ]),
    );
    assert.ok(
      violations.some((violation) => /npm install/.test(violation)),
      command,
    );
  }
});

await test('flags a recorded digest that is no longer verified', () => {
  const violations = findBunToolchainViolations(
    inputOf([
      {
        path: 'Dockerfile',
        content: validSite.replace(' | sha512sum -c -', ''),
      },
    ]),
  );
  assert.match(violations.join('\n'), /sha512sum -c/);
});

await test('requires the Dockerfile to carry a verified site', () => {
  const violations = findBunToolchainViolations(
    inputOf([{ path: 'Dockerfile', content: 'FROM node:22 AS base\n' }]),
  );
  assert.ok(
    violations.some((violation) => violation.startsWith('Dockerfile')),
    violations.join('\n'),
  );
});

await test('the repository files agree with the recorded pin', () => {
  const { packageManager } = /** @type {{packageManager: string}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const workflowsDir = '.github/workflows';
  const files = [
    { path: 'Dockerfile', content: readFileSync('Dockerfile', 'utf8') },
    ...readdirSync(workflowsDir)
      .filter((name) => name.endsWith('.yml'))
      .sort()
      .map((name) => ({
        path: `${workflowsDir}/${name}`,
        content: readFileSync(join(workflowsDir, name), 'utf8'),
      })),
  ];
  assert.deepEqual(findBunToolchainViolations({ packageManager, files }), []);
});
