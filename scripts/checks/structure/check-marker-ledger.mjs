#!/usr/bin/env node
/**
 * Debt markers have an owner again (#2429). `shortcut:` and `ponytail:`
 * comments record a deliberate limit and the trigger for upgrading it, but
 * after #1732 closed nothing stopped a new one from being added with no
 * recorded outcome. This check fails while a marker in the covered trees has
 * no row in `docs/agents/marker-ledger.md`, so each one is either accepted
 * with a rationale or re-tracked on a scoped issue before it lands.
 *
 * A marker counts when the token is followed by a space and text. The
 * convention's own documentation (`web-session-repository.port.ts`) and the
 * ledger file itself do not count. Rows are matched by file and the start of
 * the marker text, so a reworded or moved marker is reported as unledgered
 * rather than silently covering a different line.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** Trees the marker convention covers, as the sweep in #1732 and #2429. */
export const MARKER_ROOTS = ['src', 'scripts', 'test'];
export const LEDGER_PATH = 'docs/agents/marker-ledger.md';
const MARKER_PATTERN = /\b(shortcut|ponytail):\s+\S/;
const SOURCE_EXTENSION = /\.(?:ts|mts|cts|js|mjs|cjs)$/u;
/** The port file documents the convention instead of recording debt. */
const CONVENTION_DOCUMENT =
  'src/modules/auth/web-sessions/application/web-session-repository.port.ts';
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.git',
]);
/** How many leading characters a ledger row must share with its marker. */
export const MATCH_PREFIX = 40;

/** @typedef {{ path: string, text: string }} MarkerText */
/** @typedef {{ path: string, text: string, outcome: string }} LedgerRow */

/**
 * Marker occurrences in one file's text, where `text` starts at the token.
 * @param {string} content
 * @returns {{ line: number, text: string }[]}
 */
export function markersIn(content) {
  /** @type {{ line: number, text: string }[]} */
  const markers = [];
  const lines = content.split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const match = MARKER_PATTERN.exec(line);
    if (match === null) continue;
    markers.push({ line: index + 1, text: line.slice(match.index).trim() });
  }
  return markers;
}

/**
 * Every source file under the marker roots, as `/`-separated relative paths.
 * @param {string} root
 * @param {readonly string[]} [roots]
 * @returns {string[]}
 */
export function sourceFiles(root, roots = MARKER_ROOTS) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} directory */
  const walk = (directory) => {
    for (const entry of readdirSync(join(root, directory), {
      withFileTypes: true,
    })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(path);
      } else if (SOURCE_EXTENSION.test(entry.name)) {
        files.push(path.split(sep).join('/'));
      }
    }
  };
  for (const directory of roots) walk(directory);
  return files.sort((left, right) => left.localeCompare(right));
}

/**
 * The ledger rows: one `| path:line marker text | outcome |` table row per
 * marker. Header and separator rows are skipped.
 * @param {string} markdown
 * @returns {LedgerRow[]}
 */
export function ledgerRows(markdown) {
  /** @type {LedgerRow[]} */
  const rows = [];
  for (const line of markdown.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || /^\|\s*-/u.test(trimmed)) continue;
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    // The first cell names the file and line, then quotes the marker text
    // (`path:line marker text`); the marker text may itself contain a colon.
    const located = /^(\S+:\d+)\s+(.+)$/u.exec(cells[0] ?? '');
    if (located === null) continue;
    rows.push({
      path: (located[1] ?? '').replace(/:\d+$/u, ''),
      text: located[2] ?? '',
      outcome: cells[1] ?? '',
    });
  }
  return rows;
}

/**
 * How many leading characters two marker texts share, up to MATCH_PREFIX.
 * A marker that wraps over several comment lines is one text, and its ledger
 * row may quote only the first line, so coverage is decided on the shorter.
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function sharedPrefix(left, right) {
  const bound = Math.min(MATCH_PREFIX, left.length, right.length);
  let index = 0;
  while (index < bound && left[index] === right[index]) index += 1;
  return index;
}

/**
 * @param {LedgerRow} row
 * @param {string} path
 * @param {string} text
 * @returns {boolean}
 */
function covers(row, path, text) {
  return (
    row.path === path &&
    sharedPrefix(row.text, text) >=
      Math.min(MATCH_PREFIX, row.text.length, text.length)
  );
}

/**
 * Markers no ledger row covers, as `path marker text`.
 * @param {readonly MarkerText[]} files
 * @param {readonly LedgerRow[]} rows
 * @returns {string[]}
 */
export function unledgeredMarkers(files, rows) {
  return files
    .filter(({ path }) => path !== CONVENTION_DOCUMENT)
    .filter(({ path, text }) => !rows.some((row) => covers(row, path, text)))
    .map(({ path, text }) => `${path} ${text}`);
}

/**
 * Ledger rows no marker matches any more, as `path text`.
 * @param {readonly MarkerText[]} files
 * @param {readonly LedgerRow[]} rows
 * @returns {string[]}
 */
export function staleRows(files, rows) {
  return rows
    .filter((row) => !files.some(({ path, text }) => covers(row, path, text)))
    .map((row) => `${row.path} ${row.text.slice(0, MATCH_PREFIX)}`);
}

/**
 * @param {string} root
 * @returns {{ unledgered: string[], stale: string[] }}
 */
export function audit(root) {
  /** @type {MarkerText[]} */
  const files = [];
  for (const path of sourceFiles(root)) {
    for (const marker of markersIn(readFileSync(join(root, path), 'utf8'))) {
      files.push({ path, text: marker.text });
    }
  }
  const rows = ledgerRows(readFileSync(join(root, LEDGER_PATH), 'utf8'));
  return {
    unledgered: unledgeredMarkers(files, rows),
    stale: staleRows(files, rows),
  };
}

function main() {
  const { unledgered, stale } = audit(process.cwd());
  for (const marker of unledgered) {
    console.error(
      `marker-ledger: ${marker} has no row in ${LEDGER_PATH}; accept it with a rationale or re-track it on an issue`,
    );
  }
  for (const row of stale) {
    console.warn(
      `marker-ledger: row for ${row} matches no marker; remove or update it in ${LEDGER_PATH}`,
    );
  }
  if (unledgered.length > 0) process.exitCode = 1;
  else console.log('marker-ledger: every marker has a ledger row');
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
