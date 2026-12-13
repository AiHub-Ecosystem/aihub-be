#!/usr/bin/env node
/**
 * Squawk's exemption list is for history only (#1810): `.squawk.toml` names
 * every applied migration in `excluded_paths` by exact path, because a rule
 * that landed after a migration was applied has no way to reach it.
 *
 * What nothing enforced was that the list stops where history stops. Three
 * consequences followed:
 *
 *   - a new migration that trips a squawk rule was exempted by appending one
 *     more line to `excluded_paths`; CI went green and the diff was
 *     indistinguishable from the historical entries around it;
 *   - nothing distinguished an exemption for history from an exemption for
 *     code still being written, because no cutoff was asserted;
 *   - the list could grow to cover every migration, at which point squawk
 *     checked zero files and still printed `Found 0 issues`.
 *
 * The rule this gate enforces: an exemption may name a migration at or below
 * the declared historical baseline, and it must name one that exists. Moving
 * the baseline forward is then a deliberate, visible act rather than a side
 * effect of adding an entry.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * The highest migration number whose exemption is historical, declared once
 * with its reason. `0040` was the last migration already applied in Production
 * and Sandbox when the list was written; every exemption above it would be a
 * migration still in flight.
 */
export const HISTORICAL_BASELINE = 40;

/**
 * The tree the gate measures. `process.cwd()` is what the gate uses when run as
 * a package script, and what its spec points at a fixture tree; the module
 * location is only the fallback for a caller that has neither.
 * @param {string} [root]
 * @returns {string}
 */
function rootFor(root) {
  return resolve(root ?? process.cwd() ?? REPO_ROOT);
}

/** A Prisma migration directory name: a numeric prefix and a snake_case label. */
const MIGRATION_DIR = /^(?<number>\d+)_[a-z0-9_]+$/u;

/**
 * The `excluded_paths` array of `.squawk.toml`, read as TOML values rather
 * than lines (#2188): Squawk deserializes the file, so a single-quoted or
 * inline entry is as effective there as the one-double-quoted-entry-per-line
 * shape this gate used to see. The line parser silently dropped such
 * entries from this check while Squawk kept honouring them. This scan
 * decodes the string forms TOML allows as array entries — basic and
 * literal, single-line and multiline, with escapes and comments between
 * entries — and rejects anything it cannot decode instead of skipping it,
 * so a malformed list fails closed.
 * @param {string} source
 * @returns {string[]}
 */
export function parseExcludedPaths(source) {
  let index = 0;
  const length = source.length;

  /**
   * @param {string} reason
   * @returns {never}
   */
  const fail = (reason) => {
    throw new Error(`.squawk.toml: malformed excluded_paths (${reason})`);
  };

  /**
   * @param {number} [offset]
   * @returns {string | undefined}
   */
  const at = (offset = 0) => source[index + offset];

  /** @param {string | undefined} ch */
  const isBareKeyChar = (ch) => ch !== undefined && /[A-Za-z0-9_-]/u.test(ch);

  /** @param {string | undefined} ch */
  const isWhitespace = (ch) =>
    ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

  const skipComment = () => {
    while (index < length && at() !== '\n') index += 1;
  };

  const skipTrivia = () => {
    for (;;) {
      const ch = at();
      if (isWhitespace(ch)) {
        index += 1;
      } else if (ch === '#') {
        skipComment();
      } else return;
    }
  };

  const skipInlineWhitespace = () => {
    while (at() === ' ' || at() === '\t') index += 1;
  };

  /** @returns {string} */
  const readEscape = () => {
    index += 1; // the backslash
    const ch = at();
    index += 1;
    // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- default fails on any unknown escape, including undefined at end of input
    switch (ch) {
      case 'b':
        return '\b';
      case 'e':
        return '\u001b';
      case 't':
        return '\t';
      case 'n':
        return '\n';
      case 'f':
        return '\f';
      case 'r':
        return '\r';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case 'x':
      case 'u':
      case 'U': {
        const digits = ch === 'x' ? 2 : ch === 'u' ? 4 : 8;
        const hex = source.slice(index, index + digits);
        if (!new RegExp(`^[0-9A-Fa-f]{${String(digits)}}$`, 'u').test(hex)) {
          fail(`invalid \\${ch} escape`);
        }
        index += digits;
        try {
          return String.fromCodePoint(Number.parseInt(hex, 16));
        } catch {
          return fail(`invalid \\${ch} escape`);
        }
      }
      default:
        return fail(`unsupported escape \\${ch ?? ''}`);
    }
  };

  /** @returns {string} */
  const readString = () => {
    const quote = at();
    if (quote === undefined) return fail('unterminated string');
    let value = '';
    if (source.startsWith(`${quote}${quote}${quote}`, index)) {
      index += 3;
      if (at() === '\r' && at(1) === '\n') index += 2;
      else if (at() === '\n') index += 1;
      for (;;) {
        if (index >= length) fail('unterminated string');
        if (source.startsWith(`${quote}${quote}${quote}`, index)) {
          index += 3;
          return value;
        }
        const ch = at();
        if (quote === '"' && ch === '\\') {
          // A backslash ending the line trims it and the next line's
          // leading whitespace, per the TOML multiline basic string rule.
          let lookahead = index + 1;
          while (source[lookahead] === ' ' || source[lookahead] === '\t') {
            lookahead += 1;
          }
          if (
            source[lookahead] === '\n' ||
            (source[lookahead] === '\r' && source[lookahead + 1] === '\n')
          ) {
            index = lookahead;
            while (isWhitespace(at())) {
              index += 1;
            }
            continue;
          }
          value += readEscape();
          continue;
        }
        value += ch;
        index += 1;
      }
    }
    index += 1; // the opening quote
    for (;;) {
      const ch = at();
      if (ch === undefined || ch === '\n' || ch === '\r') {
        fail('unterminated string');
      }
      if (ch === quote) {
        index += 1;
        return value;
      }
      if (quote === '"' && ch === '\\') {
        value += readEscape();
        continue;
      }
      value += ch;
      index += 1;
    }
  };

  /** @type {string[] | undefined} */
  let excludedPaths;
  while (index < length) {
    const ch = at();
    if (ch === '#') {
      skipComment();
      continue;
    }
    if (ch === '"' || ch === "'") {
      readString();
      continue;
    }
    if (isBareKeyChar(ch)) {
      const start = index;
      while (index < length && isBareKeyChar(at())) index += 1;
      // A dotted key names a nested table, not the top-level list Squawk
      // deserializes, so it is not the assignment this gate validates.
      let before = start - 1;
      while (source[before] === ' ' || source[before] === '\t') before -= 1;
      if (
        source.slice(start, index) !== 'excluded_paths' ||
        source[before] === '.'
      ) {
        continue;
      }
      skipInlineWhitespace();
      if (at() !== '=') continue;
      index += 1;
      if (excludedPaths !== undefined) {
        fail('the array is defined more than once');
      }
      skipTrivia();
      if (at() !== '[') fail('expected an array');
      index += 1;
      /** @type {string[]} */
      const paths = [];
      for (;;) {
        skipTrivia();
        if (index >= length) fail('unterminated array');
        if (at() === ']') {
          index += 1;
          break;
        }
        if (at() !== '"' && at() !== "'") {
          fail(`expected a string entry, found ${JSON.stringify(at() ?? '')}`);
        }
        paths.push(readString());
        skipTrivia();
        if (index >= length) fail('unterminated array');
        if (at() === ',') {
          index += 1;
          continue;
        }
        if (at() === ']') {
          index += 1;
          break;
        }
        fail('expected "," or "]" after an entry');
      }
      excludedPaths = paths;
      continue;
    }
    index += 1;
  }
  if (excludedPaths === undefined) {
    throw new Error('.squawk.toml has no excluded_paths array');
  }
  return excludedPaths;
}

/**
 * The migration number an excluded path names, or `undefined` when the path is
 * not a `prisma/migrations/<dir>/migration.sql` shape this gate can reason
 * about. Such a path is reported separately rather than silently skipped.
 * @param {string} path
 * @returns {number | undefined}
 */
export function migrationNumberOf(path) {
  const match = /^prisma\/migrations\/(?<dir>[^/]+)\/migration\.sql$/u.exec(
    path,
  );
  const dir = match === null ? undefined : (match.groups?.['dir'] ?? undefined);
  if (dir === undefined) return undefined;
  const number = MIGRATION_DIR.exec(dir)?.groups?.['number'];
  return number === undefined ? undefined : Number(number);
}

/**
 * Every migration directory in the tree, as a set of `prisma/migrations/<dir>`
 * prefixes, so an entry naming a migration that was deleted can be reported.
 * @param {string} migrationsDir
 * @returns {Set<string>}
 */
function collectMigrationDirs(migrationsDir) {
  /** @type {Set<string>} */
  const found = new Set();
  let entries;
  try {
    entries = readdirSync(migrationsDir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    found.add(entry.name);
  }
  return found;
}

/**
 * The failures an exemption list reports, and how many exemptions were checked.
 * @param {{
 *   excludedPaths: string[],
 *   migrationDirs?: Set<string>,
 *   exists?: (path: string) => boolean,
 *   baseline?: number,
 * }} input
 * @returns {{failures: string[], checked: number}}
 */
export function evaluateExemptions({
  excludedPaths,
  migrationDirs,
  exists = (path) => existsSync(join(REPO_ROOT, path)),
  baseline = HISTORICAL_BASELINE,
}) {
  /** @type {string[]} */
  const failures = [];

  const unrecognised = excludedPaths.filter(
    (path) => migrationNumberOf(path) === undefined,
  );
  if (unrecognised.length > 0) {
    failures.push(
      `excluded_paths entries that are not prisma/migrations/<number>_<label>/migration.sql:\n${unrecognised
        .map((path) => `  - ${path}`)
        .join('\n')}\n` +
        'Name the exact migration path, or explain why the entry is not a migration',
    );
  }

  const beyondBaseline = excludedPaths.filter((path) => {
    const number = migrationNumberOf(path);
    return number !== undefined && number > baseline;
  });
  if (beyondBaseline.length > 0) {
    failures.push(
      `exempted migrations newer than the declared historical baseline (${String(baseline).padStart(4, '0')}):\n${beyondBaseline
        .map((path) => `  - ${path}`)
        .join('\n')}\n` +
        'An exemption is for applied history only. Fix the migration so it passes squawk, ' +
        'or raise HISTORICAL_BASELINE in a separate, visible change once that migration is applied',
    );
  }

  const missing = excludedPaths.filter((path) => {
    if (migrationDirs === undefined) return !exists(path);
    const dir = /^prisma\/migrations\/(?<dir>[^/]+)\//u.exec(path)?.groups?.[
      'dir'
    ];
    return dir === undefined || !migrationDirs.has(dir);
  });
  if (missing.length > 0) {
    failures.push(
      `excluded_paths entries naming a migration that does not exist:\n${missing
        .map((path) => `  - ${path}`)
        .join('\n')}\n` +
        'Delete the exemption, or restore the migration it names',
    );
  }

  return { failures, checked: excludedPaths.length };
}

/**
 * Read the repository's own exemption list and report each migration it
 * exempts. Exported for the spec; the CLI below is the only caller in the gate.
 * @param {string} root
 * @returns {{failures: string[], checked: number}}
 */
export function checkRepository(root = rootFor()) {
  const configPath = join(root, '.squawk.toml');
  const source = readFileSync(configPath, 'utf8');
  const excludedPaths = parseExcludedPaths(source);
  const migrationDirs = collectMigrationDirs(
    join(root, 'prisma', 'migrations'),
  );
  return evaluateExemptions({
    excludedPaths,
    migrationDirs,
    exists: (path) => existsSync(join(root, path)),
  });
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const { failures, checked } = checkRepository();
    if (failures.length > 0) {
      for (const failure of failures) console.error(`\n${failure}`);
      console.error('');
      process.exitCode = 1;
    } else {
      console.log(
        `Migration exemption check passed: ${String(checked)} historical exclusions, none beyond the baseline.`,
      );
    }
  } catch (error) {
    console.error(
      `\n${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
