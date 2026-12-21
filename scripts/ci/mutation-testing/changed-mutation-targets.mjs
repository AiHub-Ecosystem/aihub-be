/**
 * Stryker targets that a pull request actually changed, one path per line.
 *
 * The nightly mutation workflow mutates every declared target in five shards.
 * A pull request should only pay for the pure logic it touched: Stryker's
 * `enableFindRelatedTests` then picks the specs that exercise those files, and
 * a target with no changed file prints nothing so CI can skip the job's run
 * step without skipping the job itself.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** @param {unknown} value @returns {value is string} */
function isString(value) {
  return typeof value === 'string';
}

/** @param {readonly string[]} changed @param {readonly string[]} targets */
export function changedMutationTargets(changed, targets) {
  const changedPaths = new Set(
    changed.map((file) => file.trim().replaceAll('\\', '/')),
  );
  return targets.filter(
    (target) =>
      changedPaths.has(target.replaceAll('\\', '/')) &&
      existsSync(resolve(repoRoot, target)),
  );
}

/** @param {readonly string[]} args @returns {number} */
export function main(args) {
  const [base, head] = args;
  if (
    typeof base !== 'string' ||
    typeof head !== 'string' ||
    args.length !== 2
  ) {
    process.stderr.write(
      'usage: node changed-mutation-targets.mjs <base> <head>\n',
    );
    return 2;
  }

  const diff = spawnSync('git', ['diff', '--name-only', `${base}...${head}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (diff.error !== undefined) {
    process.stderr.write(`mutation targets: ${diff.error.message}\n`);
    return 1;
  }
  if (diff.status !== 0) {
    process.stderr.write(
      `mutation targets: git diff failed: ${String(diff.stderr).trim()}\n`,
    );
    return 1;
  }

  const config = /** @type {unknown} */ (
    require('../../../stryker.config.cjs')
  );
  const mutate =
    typeof config === 'object' && config !== null && 'mutate' in config
      ? config.mutate
      : undefined;
  if (!Array.isArray(mutate) || !mutate.every(isString)) {
    process.stderr.write(
      'mutation targets: stryker config has no mutate list\n',
    );
    return 1;
  }
  const targets = changedMutationTargets(diff.stdout.split(/\r?\n/), mutate);
  process.stdout.write(targets.length === 0 ? '' : `${targets.join('\n')}\n`);
  return 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main(process.argv.slice(2));
}
