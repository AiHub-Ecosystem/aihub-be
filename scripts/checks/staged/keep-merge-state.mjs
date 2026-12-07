import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Runs lint-staged for `check:staged` and puts back the merge state it drops
 * (#2281). In a worktree on another drive than its git directory, lint-staged
 * resolves that directory wrongly, cannot back the merge files up, and its
 * hide-and-restore deletes them, so the merge commit then fails.
 *
 * ponytail: restores only the merge files; drop this wrapper once lint-staged
 * resolves a cross-drive git directory itself.
 */
const MERGE_STATE_FILES = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'];

/** @param {string} cwd @returns {string[]} */
function mergeStatePaths(cwd) {
  return execFileSync(
    'git',
    [
      'rev-parse',
      '--path-format=absolute',
      ...MERGE_STATE_FILES.flatMap((name) => ['--git-path', name]),
    ],
    { cwd, encoding: 'utf8' },
  )
    .trim()
    .split(/\r?\n/);
}

/**
 * Runs `command`, then restores any merge file it removed; returns its exit status.
 * @param {string} command @param {string[]} args @param {string} [cwd]
 * @returns {number}
 */
export function runKeepingMergeState(command, args, cwd = process.cwd()) {
  const saved = mergeStatePaths(cwd).flatMap((path) => {
    try {
      return [[path, readFileSync(path)]];
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return [];
      throw error;
    }
  });
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  for (const [path, content] of saved) {
    // `wx` creates the file only if it is still missing, in one step.
    try {
      writeFileSync(path, content, { flag: 'wx' });
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'EEXIST'
      )
        throw error;
    }
  }
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // `bunx lint-staged` ran its `node` shebang; keep that runtime.
  const require = createRequire(import.meta.url);
  process.exitCode = runKeepingMergeState('node', [
    require.resolve('lint-staged/bin'),
    ...process.argv.slice(2),
  ]);
}
