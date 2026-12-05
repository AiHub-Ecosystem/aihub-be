#!/usr/bin/env node
/**
 * Bun toolchain pin drift check (#2122, ADR-0230).
 *
 * One Bun release is recorded here and in ADR-0230: the version in
 * `packageManager`, and the sha512 of the `@oven/bun-linux-x64` platform
 * tarball that CI jobs and the Dockerfile fetch with `npm pack`, verify
 * against this digest, and only then extract. A bump updates this record,
 * `packageManager`, every workflow, and the `Dockerfile` together; any
 * site that drifts (or switches to an unreviewed acquisition path, such
 * as a global npm install of `bun` or an action that sets Bun up) fails
 * here instead of building with a different toolchain.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** @type {Readonly<{version: string, packageVersion: string, sha512: string}>} */
export const BUN_TOOLCHAIN = Object.freeze({
  version: '1.4.5-canary.20261204.1',
  packageVersion: '1.4.5-canary.20261204.1+39b4945',
  sha512:
    'ae2a337d2e68ad46194e4877c944cb356c6e293eb0ff899c5a2083461d326e513c6a57c6f07bd875dcf7aa3f63a01d300764fa407654b6874aadb8cb83c7e490',
});

/** Acquisition paths that bypass the recorded, verified tarball. @type {ReadonlyArray<{pattern: RegExp, message: string}>} */
const FORBIDDEN = [
  {
    pattern: /setup-bun/,
    message: 'uses a Bun setup action instead of the recorded verified tarball',
  },
  {
    pattern: /bun\.sh\/install/,
    message: 'uses the bun.sh install script instead of the recorded tarball',
  },
  {
    pattern: /npm\s+(?:install|i|add)\b[^\n]*\sbun(?:@|\s|$)/m,
    message:
      'installs Bun through `npm install`, which executes the package lifecycle without verifying the recorded digest first',
  },
  {
    pattern: /oven\/bun:/,
    message:
      'references a Bun container image instead of the recorded verified tarball',
  },
];

/**
 * @param {{packageManager: string, files: ReadonlyArray<{path: string, content: string}>}} input
 * @param {Readonly<{version: string, packageVersion: string, sha512: string}>} [record]
 * @returns {string[]}
 */
export function findBunToolchainViolations(
  { packageManager, files },
  record = BUN_TOOLCHAIN,
) {
  /** @type {string[]} */
  const violations = [];
  if (packageManager !== `bun@${record.version}`) {
    violations.push(
      `package.json: packageManager "${packageManager}" does not match the recorded bun@${record.version}; bump the record, ADR-0230, and every acquisition site together`,
    );
  }
  for (const { path, content } of files) {
    for (const { pattern, message } of FORBIDDEN) {
      if (pattern.test(content)) violations.push(`${path}: ${message}`);
    }
    for (const match of content.matchAll(/\bbun@([^\s"']+)/g)) {
      if (match[1] !== record.version) {
        violations.push(
          `${path}: bun@${match[1]} does not match the recorded bun@${record.version}`,
        );
      }
    }
    const specs = [...content.matchAll(/@oven\/bun-linux-x64@([^\s"']+)/g)];
    for (const match of specs) {
      if (match[1] !== record.packageVersion) {
        violations.push(
          `${path}: @oven/bun-linux-x64[${match[1]}] does not match the recorded ${record.packageVersion}`,
        );
      }
    }
    for (const match of content.matchAll(
      /(?:oven-)?bun-linux-x64-([A-Za-z0-9.+~-]+)\.tgz/g,
    )) {
      if (match[1] !== record.version) {
        violations.push(
          `${path}: tarball ${match[0]} does not match the recorded ${record.version} tarball`,
        );
      }
    }
    const digests = [...content.matchAll(/\b[0-9a-f]{128}\b/g)];
    for (const match of digests) {
      if (match[0] !== record.sha512) {
        violations.push(
          `${path}: sha512 digest ${match[0]} does not match the recorded digest ${record.sha512}`,
        );
      }
    }
    if (specs.length !== digests.length) {
      violations.push(
        `${path}: ${specs.length} verified acquisition site(s) but ${digests.length} recorded sha512 digest(s); every site must verify the tarball against the recorded digest before extracting it`,
      );
    }
    if ([...content.matchAll(/sha512sum -c/g)].length < specs.length) {
      violations.push(
        `${path}: a recorded digest is not checked with \`sha512sum -c\` before the tarball is extracted`,
      );
    }
    if (path === 'Dockerfile' && specs.length === 0) {
      violations.push(
        'Dockerfile: no verified Bun acquisition site found; the build stage must fetch the recorded tarball',
      );
    }
  }
  return violations;
}

function main() {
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
  const violations = findBunToolchainViolations({ packageManager, files });
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Bun toolchain pin check passed: bun@${BUN_TOOLCHAIN.version} sha512 ${BUN_TOOLCHAIN.sha512}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
