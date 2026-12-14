#!/usr/bin/env node
/**
 * Source file length ceiling (ADR-0110): hand-written source files are capped
 * at 500 code lines (blank lines and comments excluded). Scope (ADR-0110 as
 * amended 2026-12-08, #1418/#1147): src/ non-spec TypeScript only; scripts/
 * and spec files are out of scope. Composition roots,
 * single-schema configuration, and catalogues are exempt with stated reasons.
 * The historical grandfather list was removed when its tracked splits landed.
 * Files at 80% of the ceiling or more are listed as a warn-only watchlist
 * (#1731) so an approaching split surfaces before the ceiling fails; exempt
 * files are not watchlisted. Spec files carry no ceiling either, but since
 * #1573 they join the watchlist warn-only from 400 code lines so an
 * oversized spec surfaces instead of growing unseen.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import process from 'node:process';

const root = process.cwd();
const srcDir = join(root, 'src');

/** @param {string} dir @returns {string[]} */
function collectFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
    .filter((p) => !p.includes(`${sep}testing${sep}`));
}

/** @param {string} file @returns {number} */
function codeLines(file) {
  let n = 0;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    if (
      s.startsWith('//') ||
      s.startsWith('/*') ||
      s.startsWith('*') ||
      s.startsWith('*/')
    )
      continue;
    n += 1;
  }
  return n;
}

const CEILING = 500;
/** Warn-only watchlist threshold: 80% of the ceiling (#1731). */
const WARN_LINES = 400;

// Exempt by design (ADR-0110); no ceiling.
/** @type {Map<string, string>} */
const exempt = new Map([
  ['src/modules/identity/identity.module.ts', 'composition root'],
  [
    'src/config/runtime-configuration.ts',
    'single-schema configuration (ADR-0075)',
  ],
  ['src/catalog/public-routes.ts', 'route catalogue'],
]);

/** @param {string} rel @param {number} lines @returns {string | undefined} */
function violation(rel, lines) {
  if (exempt.has(rel)) return undefined;
  return lines > CEILING
    ? `${lines} code lines exceeds the ${CEILING}-line ceiling (ADR-0110).`
    : undefined;
}

let failed = false;
/** @type {{rel: string, lines: number}[]} */
const warnings = [];
/** @type {{rel: string, lines: number}[]} */
const specWarnings = [];
for (const file of collectFiles(srcDir)) {
  const rel = relative(root, file).replace(/\\/g, '/');
  if (rel.includes('/generated/')) continue;
  if (exempt.has(rel)) continue;
  const lines = codeLines(file);
  if (rel.endsWith('.spec.ts')) {
    if (lines >= WARN_LINES) specWarnings.push({ rel, lines });
    continue;
  }
  const message = violation(rel, lines);
  if (message !== undefined) {
    console.error(`${rel}: ${message}`);
    failed = true;
  } else if (lines >= WARN_LINES) {
    warnings.push({ rel, lines });
  }
}
warnings.sort((a, b) => b.lines - a.lines || a.rel.localeCompare(b.rel));
for (const { rel, lines } of warnings)
  console.log(
    `file-size watchlist: ${rel} has ${lines} code lines (80% of the ${CEILING}-line ceiling)`,
  );
specWarnings.sort((a, b) => b.lines - a.lines || a.rel.localeCompare(b.rel));
for (const { rel, lines } of specWarnings)
  console.log(
    `spec-file watchlist: ${rel} has ${lines} code lines (80% of the ${CEILING}-line ceiling, warn-only #1573)`,
  );

if (failed) process.exitCode = 1;
else console.log('File-size ceiling check passed.');
