/**
 * Fails when `src` or `test` holds a clone the branch's fork point does not.
 *
 * `jscpd --baseline-from-ref` checks out the whole base tree on every run: on
 * 2026-12-26 that cost 8-16 s around a scan of 1-2 s, and an interrupted run
 * left its worktree registered. The fingerprints of one commit never change, so
 * this keeps them per commit, jscpd version and configuration, and exports only
 * the scanned folders to build them. CI starts without a cache and keeps
 * `check:duplication:full`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';

const PATHS = ['src', 'test'];
const CONFIG = '.jscpd.json';

const root = process.cwd();
const jscpdPackage = createRequire(import.meta.url).resolve(
  'jscpd/package.json',
);
const jscpd = join(dirname(jscpdPackage), 'run-jscpd.js');

/** @param {string[]} args @param {NodeJS.ProcessEnv} [env] @returns {string} */
function git(args, env = process.env) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', env }).trim();
}

/** @param {string} cwd @param {string[]} args @returns {number} */
function scan(cwd, args) {
  const result = spawnSync(
    process.execPath,
    [jscpd, ...PATHS, '--config', join(root, CONFIG), '--silent', ...args],
    { cwd, stdio: 'inherit' },
  );
  if (result.error) console.error(result.error.message);
  return result.status ?? 1;
}

/** @param {string} commit @param {string} target @returns {number} */
function buildBaseline(commit, target) {
  const scratch = join(root, 'temp');
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, 'duplication-base-'));
  try {
    const tree = join(work, 'tree');
    // A private index leaves the developer's staged changes alone.
    const env = { ...process.env, GIT_INDEX_FILE: join(work, 'index') };
    for (const path of PATHS) {
      git(['read-tree', `--prefix=${path}/`, `${commit}:${path}`], env);
    }
    git(['checkout-index', '--all', `--prefix=${tree}/`], env);

    const built = join(work, 'baseline.json');
    // `temp/` is ignored by git, and the export holds tracked files only.
    const status = scan(tree, [
      '--no-gitignore',
      '--baseline',
      built,
      '--update-baseline',
    ]);
    if (status !== 0) return status;
    mkdirSync(dirname(target), { recursive: true });
    // A rename, so an interrupted run cannot leave half a baseline behind.
    renameSync(built, target);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const commit = git(['merge-base', 'HEAD', 'origin/main']);
const key = createHash('sha256')
  .update(commit)
  .update(readFileSync(jscpdPackage))
  .update(readFileSync(join(root, CONFIG)))
  .digest('hex');
const baseline = join(root, 'node_modules', '.cache', 'jscpd', `${key}.json`);

const built = existsSync(baseline) ? 0 : buildBaseline(commit, baseline);
process.exitCode =
  built === 0
    ? scan(root, ['--baseline', baseline, '--fail-on-new-clones', '0'])
    : built;
