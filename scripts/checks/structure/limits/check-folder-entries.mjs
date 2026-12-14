#!/usr/bin/env node
/**
 * Folder-entry ceilings (#1347): the folder sizes AGENTS.md states as rules
 * are measured here, so the rule cannot drift silently the way scripts/checks
 * did between #566 and #1770.
 *
 * Scope, recorded here and in AGENTS.md so "each root" is not ambiguous:
 *   - 15-entry ceiling: the six scripts roots (scripts/{cli,ops,generate,
 *     checks,ci,runtime}), the Operator CLI root (src/cli/), and the test
 *     roots the grouping sentence names (test/, test/cli/, test/integration/,
 *     test/db/). The database lane is measured as its own root (#1829)
 *     because it runs under separate test commands and database fixtures,
 *     not as part of the generic integration-spec root. Each direct
 *     subfolder of test/db/ keeps the same 15-entry ceiling (#2340); the
 *     three already over it are baselined in the allowlist below and may
 *     not grow until they are split by concern.
 *   - Watchlist (#1731, warn-only): every directory under src/, test/ and
 *     scripts/ with at least 16 direct entries is listed on stdout without
 *     failing the gate, so growth toward a ceiling surfaces before it
 *     fails. The exempt fixture tree below is skipped whole.
 *   - Exempt trees (#1829): test/fixtures/ holds captured or generated
 *     provider payloads, and prisma/migrations/ is append-only migration
 *     history. Their entry counts track those artifacts, not authored
 *     folder organization, so the 15-entry ceiling does not apply to them.
 *   - 20-entry ceiling: every layer folder under src/modules/ — a directory
 *     named application, domain, infrastructure, presentation, public or
 *     testing at any depth — plus each direct feature subfolder of one, the
 *     way the Gateway and Metering ceilings are stated since #1555 and the
 *     testing/ ceiling since #1821.
 *   - The measured set above is the whole ceiling (ADR-0082 as amended,
 *     #1823): folders outside it are intentionally unbounded and surface
 *     only through the warn-only watchlist.
 *
 * Over-ceiling folders are grandfathered only through the explicit allowlist
 * below. An entry is a debt record, not a permission to grow: it pins the
 * count the folder held when it was recorded, the live count is printed on
 * every run, and a folder that gains entries past its baseline fails. The
 * allowlist is expected to shrink as the tracked reductions land — since
 * #1770 it records only the three test/db concern folders baselined by
 * #2340, and a folder measured back within its ceiling while still listed
 * is reported for removal.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const SCRIPTS_CEILING = 15;
export const LAYER_CEILING = 20;
/** Warn-only watchlist threshold: one entry past the 15-entry ceiling (#1731). */
export const WATCHLIST_MIN = 16;
/** Roots the warn-only watchlist walks (#1731). */
const WATCHLIST_ROOTS = ['src', 'test', 'scripts'];

/** The six scripts roots, Operator CLI root, and named test roots. */
export const MEASURED_ROOTS = [
  'scripts/ci',
  'scripts/cli',
  'scripts/generate',
  'scripts/checks',
  'scripts/ops',
  'scripts/runtime',
  'src/cli',
  'test',
  'test/cli',
  'test/integration',
  'test/db',
];

export const LAYER_DIRS = new Set([
  'application',
  'domain',
  'infrastructure',
  'presentation',
  'public',
  // #1821: a module's cross-feature testing/ folder (Auth's HTTP specs and
  // in-memory adapters) keeps the same ceiling as a layer folder, and so does
  // each concern subfolder it is split into.
  'testing',
]);

/**
 * Grandfathered over-ceiling folders. The baseline pins the direct-entry
 * count the folder held when it was recorded; growth past it fails.
 *
 * FOLDER_ENTRIES_ALLOWLIST lets the spec inject entries around the static
 * map: it is test-only wiring, and a malformed value fails the run rather
 * than being ignored.
 * @type {Map<string, {baseline: number, note: string}>}
 */
export const ALLOWLIST = new Map([
  // #2340: baselined at the direct-entry count each folder held when the
  // test/db subfolder ceiling landed; split by concern to remove an entry.
  // All three concern folders have been split by concern (auth, identity,
  // shared), so the allowlist is currently empty.
]);

/** @returns {Map<string, {baseline: number, note: string}>} */
export function allowlistForRun() {
  const raw = process.env.FOLDER_ENTRIES_ALLOWLIST;
  if (raw === undefined || raw === '') return ALLOWLIST;
  const injected =
    /** @type {Record<string, {baseline: number, note: string}>} */ (
      JSON.parse(raw)
    );
  return new Map([...ALLOWLIST, ...Object.entries(injected)]);
}

/** @param {string} dir @returns {string[]} */
function listDir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Every layer folder under src/modules/ and every direct feature subfolder of
 * one, as posix-relative paths. A directory whose own name is a layer name is
 * measured at any depth; a directory whose parent is a layer folder is the
 * feature subfolder the Gateway and Metering rule caps.
 * @param {string} dir @param {string} rel @returns {string[]}
 */
export function collectLayerFolders(dir, rel) {
  /** @type {string[]} */
  const out = [];
  const parentIsLayer = LAYER_DIRS.has(rel.split('/').pop() ?? '');
  for (const entry of listDir(dir)) {
    const child = join(dir, entry);
    const childRel = `${rel}/${entry}`;
    try {
      readdirSync(child, { withFileTypes: true });
    } catch {
      continue; // a file, not a directory
    }
    if (LAYER_DIRS.has(entry) || parentIsLayer) out.push(childRel);
    out.push(...collectLayerFolders(child, childRel));
  }
  return out;
}

/**
 * Direct subfolders of one measured root, as posix-relative paths (#2340:
 * the concern folders kept directly under test/db/).
 * @param {string} dir @param {string} rel @returns {string[]}
 */
export function collectDirectSubfolders(dir, rel) {
  return listDir(dir)
    .filter((entry) => {
      try {
        readdirSync(join(dir, entry), { withFileTypes: true });
        return true;
      } catch {
        return false; // a file, not a directory
      }
    })
    .map((entry) => `${rel}/${entry}`)
    .sort();
}

/**
 * Every directory under the watched roots holding at least WATCHLIST_MIN
 * direct entries (#1731, warn-only). The exempt fixture tree is skipped
 * whole; measured folders are listed too, so growth toward a ceiling
 * surfaces before it fails.
 * @param {string} root @returns {{folder: string, count: number}[]}
 */
export function collectWatchlistFolders(root) {
  /** @type {{folder: string, count: number}[]} */
  const out = [];
  /** @param {string} dir @param {string} rel */
  const walk = (dir, rel) => {
    const entries = listDir(dir);
    if (entries.length >= WATCHLIST_MIN)
      out.push({ folder: rel, count: entries.length });
    for (const entry of entries) {
      const childRel = `${rel}/${entry}`;
      if (childRel === 'test/fixtures') continue;
      const child = join(dir, entry);
      try {
        readdirSync(child, { withFileTypes: true });
      } catch {
        continue; // a file, not a directory
      }
      walk(child, childRel);
    }
  };
  for (const watchRoot of WATCHLIST_ROOTS)
    walk(join(root, watchRoot), watchRoot);
  return out.sort(
    (a, b) => b.count - a.count || a.folder.localeCompare(b.folder),
  );
}

/**
 * The outcome one measured folder produces and the message to report.
 * @param {{
 *   folder: string,
 *   count: number,
 *   ceiling: number,
 *   allowlisted?: {baseline: number, note: string},
 * }} input
 * @returns {{
 *   outcome: 'ok' | 'shrink' | 'grandfathered' | 'over' | 'grew',
 *   message: string,
 * }}
 */
export function evaluateFolder({ folder, count, ceiling, allowlisted }) {
  const rule =
    ceiling === SCRIPTS_CEILING
      ? 'AGENTS.md: "Keep each root at 15 direct entries or fewer"'
      : 'AGENTS.md: layer folders under src/modules/ hold 20 direct entries or fewer';
  const over = `${folder} holds ${count} direct entries against the ${ceiling}-entry ceiling (${rule})`;
  if (count <= ceiling) {
    return allowlisted
      ? {
          outcome: 'shrink',
          message: `${folder} is back within its ceiling at ${count} direct entries; remove it from the allowlist`,
        }
      : { outcome: 'ok', message: '' };
  }
  if (!allowlisted) return { outcome: 'over', message: over };
  if (count > allowlisted.baseline)
    return {
      outcome: 'grew',
      message: `${over}; it is grandfathered at ${allowlisted.baseline} (${allowlisted.note}) and may not grow`,
    };
  return {
    outcome: 'grandfathered',
    message: `${folder} is grandfathered at ${count} direct entries against its ceiling (${allowlisted.note})`,
  };
}

function run() {
  const root = process.cwd();
  let failed = false;
  /** @param {{outcome: string, message: string}} result */
  const report = ({ outcome, message }) => {
    if (outcome === 'ok') return;
    if (outcome === 'over' || outcome === 'grew') {
      process.stderr.write(`folder-entries: ${message}\n`);
      failed = true;
    } else {
      process.stdout.write(`folder-entries: ${message}\n`);
    }
  };
  const allowlist = allowlistForRun();
  for (const folder of MEASURED_ROOTS)
    report(
      evaluateFolder({
        folder,
        count: listDir(join(root, folder)).length,
        ceiling: SCRIPTS_CEILING,
        allowlisted: allowlist.get(folder),
      }),
    );
  for (const rel of collectDirectSubfolders(join(root, 'test/db'), 'test/db'))
    report(
      evaluateFolder({
        folder: rel,
        count: listDir(join(root, rel)).length,
        ceiling: SCRIPTS_CEILING,
        allowlisted: allowlist.get(rel),
      }),
    );
  for (const { folder, count } of collectWatchlistFolders(root))
    process.stdout.write(
      `folder-entries watchlist: ${folder} holds ${count} direct entries\n`,
    );
  for (const rel of collectLayerFolders(
    join(root, 'src/modules'),
    'src/modules',
  ))
    report(
      evaluateFolder({
        folder: rel,
        count: listDir(join(root, rel)).length,
        ceiling: LAYER_CEILING,
        allowlisted: allowlist.get(rel),
      }),
    );
  if (failed) {
    process.stderr.write(
      'folder-entries: split the folder by concern or record it in the allowlist with a tracked reduction\n',
    );
    process.exitCode = 1;
  } else {
    console.log('Folder-entry ceiling check passed.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run();
