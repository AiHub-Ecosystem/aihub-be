#!/usr/bin/env node
/**
 * Working-tree hygiene (#1569): throwaway files live under `temp/` at the
 * repository root and are deleted before the task reports done (AGENTS.md,
 * "Working files"). A `.tmp-*` entry anywhere else — the source tree, test
 * fixtures, scripts, or docs — is scratch that escaped that rule, so this
 * check fails while one exists. `temp/` itself is the one allowed home, and
 * dependency/build output trees are not scanned.
 */
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** Trees the working-files rule covers: scratch belongs in none of them. */
export const TMP_SCRATCH_TREES = ['src', 'scripts', 'test', 'docs'];

/** @type {ReadonlySet<string>} directory names never descended into */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', '.git']);

/**
 * Paths (repository-relative, `/`-separated) whose entry name is scratch:
 * a `.tmp-*` segment inside a covered tree, or a `.tmp-*` entry at the
 * repository root. The same entry under `temp/` is the allowed home.
 * @param {readonly string[]} paths
 * @returns {string[]}
 */
export function findTmpScratchViolations(paths) {
  /** @type {string[]} */
  const violations = [];
  for (const path of paths) {
    const segments = path.split('/');
    const scratchIndex = segments.findIndex((segment) =>
      segment.startsWith('.tmp-'),
    );
    if (scratchIndex === -1) continue;
    const inCoveredTree =
      scratchIndex > 0 && TMP_SCRATCH_TREES.includes(segments[0] ?? '');
    const atRepositoryRoot = scratchIndex === 0 && segments.length === 1;
    if (inCoveredTree || atRepositoryRoot) {
      violations.push(
        `${path}: scratch entry must live under temp/ at the repository root and be deleted before reporting done`,
      );
    }
  }
  return violations;
}

/**
 * Every entry name under the covered trees, repository-relative. A `.tmp-*`
 * directory is reported as itself and not descended into.
 * @param {string} root
 * @returns {string[]}
 */
export function collectScratchCandidates(root) {
  /** @type {string[]} */
  const paths = [];
  /** @param {string} absolute */
  const walk = (absolute) => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      const entryPath = join(absolute, entry.name);
      paths.push(relative(root, entryPath).split(sep).join('/'));
      if (entry.isDirectory() && !entry.name.startsWith('.tmp-')) {
        walk(entryPath);
      }
    }
  };
  for (const tree of TMP_SCRATCH_TREES) {
    try {
      walk(join(root, tree));
    } catch {
      // A missing tree has no scratch to report.
    }
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.tmp-')) paths.push(entry.name);
  }
  return paths;
}

function main() {
  const violations = findTmpScratchViolations(
    collectScratchCandidates(process.cwd()),
  );
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation);
    process.exitCode = 1;
    return;
  }
  console.log('tmp-scratch: OK');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
