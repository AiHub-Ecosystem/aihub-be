import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { runKeepingMergeState } from './keep-merge-state.mjs';

// What lint-staged does to an in-progress merge in a worktree on another drive
// than its git directory (#2281): its hide-and-restore leaves no merge files.
const DROP_MERGE_STATE = `
const { execFileSync } = require('node:child_process');
const { rmSync } = require('node:fs');
for (const name of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE']) {
  const path = execFileSync('git', ['rev-parse', '--git-path', name], { encoding: 'utf8' }).trim();
  rmSync(path, { force: true });
}
process.exit(Number(process.argv[1] ?? 0));
`;

/** @param {string} cwd @param {string[]} args @returns {string} */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A repository stopped in the middle of a merge, as `git merge --no-commit` leaves it. */
async function repositoryMidMerge() {
  const cwd = await mkdtemp(join(tmpdir(), 'keep-merge-state-'));
  git(cwd, 'init', '--quiet', '--initial-branch=main');
  git(cwd, 'config', 'user.email', 'spec@example.com');
  git(cwd, 'config', 'user.name', 'Spec');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(cwd, 'base.txt'), 'base\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '--quiet', '--message', 'base');
  git(cwd, 'switch', '--quiet', '--create', 'topic');
  await writeFile(join(cwd, 'topic.txt'), 'topic\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '--quiet', '--message', 'topic');
  git(cwd, 'switch', '--quiet', 'main');
  await writeFile(join(cwd, 'main.txt'), 'main\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '--quiet', '--message', 'main');
  git(cwd, 'merge', '--quiet', '--no-ff', '--no-commit', 'topic');
  return cwd;
}

/** @param {string} cwd */
function mergeHeadPath(cwd) {
  return git(
    cwd,
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'MERGE_HEAD',
  );
}

/** @param {string} cwd */
function parentCount(cwd) {
  return (
    git(cwd, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length - 1
  );
}

await test('a command that drops the merge state leaves nothing to commit as a merge', async () => {
  const cwd = await repositoryMidMerge();
  try {
    spawnSync(process.execPath, ['-e', DROP_MERGE_STATE], { cwd });

    assert.equal(existsSync(mergeHeadPath(cwd)), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

await test('puts the merge state back, so the commit keeps both parents', async () => {
  const cwd = await repositoryMidMerge();
  try {
    const mergeHead = readFileSync(mergeHeadPath(cwd), 'utf8');

    const status = runKeepingMergeState(
      process.execPath,
      ['-e', DROP_MERGE_STATE],
      cwd,
    );

    assert.equal(status, 0);
    assert.equal(readFileSync(mergeHeadPath(cwd), 'utf8'), mergeHead);
    git(cwd, 'commit', '--quiet', '--no-edit');
    assert.equal(parentCount(cwd), 2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

await test('returns the command status and still restores the merge after a failure', async () => {
  const cwd = await repositoryMidMerge();
  try {
    const status = runKeepingMergeState(
      process.execPath,
      ['-e', DROP_MERGE_STATE, '3'],
      cwd,
    );

    assert.equal(status, 3);
    assert.equal(existsSync(mergeHeadPath(cwd)), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

await test('creates no merge state when no merge is in progress', async () => {
  const cwd = await repositoryMidMerge();
  try {
    git(cwd, 'commit', '--quiet', '--no-edit');

    const status = runKeepingMergeState(process.execPath, ['-e', ''], cwd);

    assert.equal(status, 0);
    assert.equal(existsSync(mergeHeadPath(cwd)), false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
