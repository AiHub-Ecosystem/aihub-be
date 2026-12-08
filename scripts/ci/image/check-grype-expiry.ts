import { readFileSync } from 'node:fs';

/**
 * Enforces the expiry recorded in each `.grype.yaml` ignore reason (#2261).
 *
 * Grype treats `reason` as human-readable metadata and has no expiry field,
 * so the repository check parses every accepted entry, requires exactly one
 * `expires YYYY-MM-DD`, and fails when that date is before the evaluation
 * date (current UTC date, or `GRYPE_EXPIRY_EVALUATION_DATE` when injected).
 */

export interface GrypeException {
  readonly vulnerability: string;
  readonly reason: string;
  readonly packageName: string;
  readonly packageType: string;
  readonly packageLocation: string;
}

const EXPIRY_RE = /\bexpires\s+(\d{4}-\d{2}-\d{2})\b/g;

export function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function unquote(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Parses the ignore entries of a `.grype.yaml`: one `- vulnerability:` per
 * entry with its `reason:` and nested `package:` selector. Comment lines
 * (including the documented example in the file header) never start entries.
 */
export function parseGrypeExceptions(text: string): GrypeException[] {
  const entries: GrypeException[] = [];
  let current:
    | {
        vulnerability: string;
        reason: string;
        packageName: string;
        packageType: string;
        packageLocation: string;
      }
    | undefined;
  let packageIndent = -1;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue;

    const entryStart = /^\s*-\s*vulnerability:\s*(\S+)\s*$/.exec(line);
    if (entryStart !== null) {
      current = {
        vulnerability: unquote(entryStart[1] as string),
        reason: '',
        packageName: '',
        packageType: '',
        packageLocation: '',
      };
      entries.push(current);
      packageIndent = -1;
      continue;
    }
    if (current === undefined) continue;

    const packageLine = /^(\s+)package:\s*$/.exec(line);
    if (packageLine !== null) {
      packageIndent = (packageLine[1] as string).length;
      continue;
    }

    if (packageIndent >= 0) {
      const indent = line.length - line.trimStart().length;
      if (trimmed !== '' && indent <= packageIndent) {
        packageIndent = -1;
      } else {
        const field = /^\s+(name|type|location):\s*(\S+)\s*$/.exec(line);
        if (field !== null) {
          const value = unquote(field[2] as string);
          if (field[1] === 'name') current.packageName = value;
          else if (field[1] === 'type') current.packageType = value;
          else current.packageLocation = value;
        }
        continue;
      }
    }

    const reason = /^\s+reason:\s*(.*)$/.exec(line);
    if (reason !== null) {
      current.reason = unquote((reason[1] as string).trim());
    }
  }
  return entries;
}

/** The single valid expiry in a reason, or undefined when missing/ambiguous/malformed. */
function expiryOf(reason: string): string | undefined {
  const matches = [...reason.matchAll(EXPIRY_RE)];
  if (matches.length !== 1) return undefined;
  const date = matches[0]?.[1] as string;
  return isCalendarDate(date) ? date : undefined;
}

export function findGrypeExpiryViolations(
  entries: readonly GrypeException[],
  today: string,
): string[] {
  const violations: string[] = [];
  for (const entry of entries) {
    const selector =
      [entry.packageName, entry.packageType, entry.packageLocation]
        .filter((part) => part !== '')
        .join('/') || 'no package selector';
    const expiry = expiryOf(entry.reason);
    if (expiry === undefined) {
      violations.push(
        `${entry.vulnerability} (${selector}): missing or malformed 'expires YYYY-MM-DD' in reason; add exactly one expiry date`,
      );
      continue;
    }
    if (expiry < today) {
      violations.push(
        `${entry.vulnerability} (${selector}): exception expired ${expiry}; renew the date in .grype.yaml or remove the ignore entry`,
      );
    }
  }
  return violations;
}

function main(): void {
  const configPath = process.argv[2] ?? '.grype.yaml';
  const today =
    process.env['GRYPE_EXPIRY_EVALUATION_DATE'] ??
    new Date().toISOString().slice(0, 10);
  if (!isCalendarDate(today)) {
    console.error(
      `grype-expiry: evaluation date ${today} is not a YYYY-MM-DD calendar date`,
    );
    process.exitCode = 1;
    return;
  }
  const entries = parseGrypeExceptions(readFileSync(configPath, 'utf8'));
  const violations = findGrypeExpiryViolations(entries, today);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`grype-expiry: ${violation}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `grype-expiry: OK — ${entries.length} accepted exception(s) unexpired at ${today}`,
  );
}

if (process.argv[1]?.endsWith('check-grype-expiry.ts') === true) {
  main();
}
