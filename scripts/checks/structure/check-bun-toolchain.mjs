#!/usr/bin/env node
/**
 * Bun toolchain pin check (#2122, ADR-0230).
 *
 * Bun is acquired in exactly two places: the composite action every workflow
 * uses, and one `RUN` in the `Dockerfile`. Both must match, character for
 * character, the text built from the record below: download with `npm pack`,
 * verify the recorded sha512, extract only the binary, assert the revision it
 * reports. A bump edits the record, `packageManager` and both sites together.
 *
 * No other workflow, action or `Dockerfile` line may acquire Bun. That part is
 * a pattern list, so it catches drift and mistakes, not an author determined
 * to hide a download.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const VERSION = '1.4.5-canary.20261204.1';
const PACKAGE_SPEC = `@oven/bun-linux-x64@${VERSION}+39b4945`;
const TARBALL = `oven-bun-linux-x64-${VERSION}.tgz`;
const REVISION = '1.4.6-canary.1+97931a5cd';
const SHA512 =
  'ae2a337d2e68ad46194e4877c944cb356c6e293eb0ff899c5a2083461d326e513c6a57c6f07bd875dcf7aa3f63a01d300764fa407654b6874aadb8cb83c7e490';

export const ACTION_PATH = '.github/actions/install-bun/action.yml';

const ACTION = `name: Install Bun
description: Fetch the pinned Bun tarball, verify its recorded sha512, then extract only the binary (ADR-0230).

runs:
  using: composite
  steps:
    - shell: bash
      run: |
        set -euo pipefail
        dir="$RUNNER_TEMP/bun-toolchain"
        mkdir -p "$dir/bin"
        npm pack --pack-destination "$dir" ${PACKAGE_SPEC}
        echo "${SHA512}  $dir/${TARBALL}" | sha512sum -c -
        tar -xzf "$dir/${TARBALL}" -C "$dir" package/bin/bun
        install -m 0755 "$dir/package/bin/bun" "$dir/bin/bun"
        ln -sf bun "$dir/bin/bunx"
        test "$("$dir/bin/bun" --revision)" = "${REVISION}"
        echo "$dir/bin" >> "$GITHUB_PATH"
`;

const DOCKERFILE_RUN = `RUN npm pack --pack-destination /tmp ${PACKAGE_SPEC} \\
  && echo "${SHA512}  /tmp/${TARBALL}" | sha512sum -c - \\
  && tar -xzf /tmp/${TARBALL} -C /tmp package/bin/bun \\
  && install -m 0755 /tmp/package/bin/bun /usr/local/bin/bun \\
  && test "$(bun --revision)" = "${REVISION}" \\
  && rm -rf /tmp/${TARBALL} /tmp/package
`;

const FORBIDDEN = [
  /setup-bun/,
  /oven-sh\/|oven\/bun|@oven\//,
  /bun\.(?:sh|com)\/install/,
  /\bbun@/,
  /\b(?:npm|npx|pnpm|yarn|corepack)\b.*?[\s"']bun(?=[\s"'@;&|)]|$)/,
  /\/usr\/local\/bin\/bun\b/,
];

/** @typedef {{packageManager: string, files: {path: string, content: string}[]}} ToolchainInput */

/**
 * The lines that acquire Bun, ignoring comment lines and joining `\`
 * continuations so a split command is read as one.
 *
 * @param {string} content
 * @returns {string[]}
 */
function acquisitionLines(content) {
  return content
    .replace(/^\s*#.*$/gm, '')
    .replace(/\\\n\s*/g, ' ')
    .split('\n')
    .filter((line) => FORBIDDEN.some((pattern) => pattern.test(line)));
}

/**
 * @param {ToolchainInput} input
 * @returns {string[]}
 */
export function findBunToolchainViolations({ packageManager, files }) {
  /** @type {string[]} */
  const violations = [];
  if (packageManager !== `bun@${VERSION}`) {
    violations.push(
      `package.json: packageManager "${packageManager}" is not the recorded bun@${VERSION}`,
    );
  }
  if (!files.some((file) => file.path === ACTION_PATH)) {
    violations.push(`${ACTION_PATH}: the verified install action is missing`);
  }
  for (const { path, content } of files) {
    let rest = content.replaceAll('\r\n', '\n');
    if (path === ACTION_PATH) {
      if (rest !== ACTION) {
        violations.push(`${path}: differs from the recorded verified steps`);
      }
      continue;
    }
    if (path === 'Dockerfile') {
      const parts = rest.split(DOCKERFILE_RUN);
      if (parts.length !== 2) {
        violations.push(
          `${path}: the recorded verified RUN instruction must appear exactly once`,
        );
      }
      rest = parts.join('');
    }
    for (const line of acquisitionLines(rest)) {
      violations.push(
        `${path}: acquires Bun outside the verified sites: ${line.trim()}`,
      );
    }
  }
  return violations;
}

/** @returns {ToolchainInput} */
export function readToolchainInput() {
  const { packageManager } = /** @type {{packageManager: string}} */ (
    JSON.parse(readFileSync('package.json', 'utf8'))
  );
  const paths = [
    'Dockerfile',
    ...readdirSync('.github/workflows')
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => `.github/workflows/${name}`),
    ...readdirSync('.github/actions')
      .flatMap((name) => [
        `.github/actions/${name}/action.yml`,
        `.github/actions/${name}/action.yaml`,
      ])
      .filter((path) => existsSync(path)),
  ];
  return {
    packageManager,
    files: paths.map((path) => ({ path, content: readFileSync(path, 'utf8') })),
  };
}

function main() {
  const violations = findBunToolchainViolations(readToolchainInput());
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Bun toolchain pin check passed: ${PACKAGE_SPEC} sha512 ${SHA512}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
