import type { TSchema } from '@sinclair/typebox';
import { ValueErrorType } from '@sinclair/typebox/errors';
import { Value } from '@sinclair/typebox/value';

import { isRecord } from '@/common/is-record';

/**
 * How much of a refused body the operator log and the caller are told (#1213).
 *
 * A caller decides how many failures a body has and how long its property
 * names are, so both reports stop at an entry count and at a size in UTF-8
 * bytes of JSON. `MAX_EXAMINED_ERRORS` ends the walk itself: repeated failures
 * add nothing to a report, so its own limits would never stop one.
 */
const MAX_EXAMINED_ERRORS = 200;
export const DIAGNOSTIC_LIMIT = { entries: 20, bytes: 4_096 } as const;
export const DETAILS_LIMIT = { entries: 50, bytes: 8_192 } as const;

/** Longer pointers hold a long caller-chosen name; see `callerPath`. */
const MAX_POINTER_LENGTH = 512;

/** Stands for a property name the schema does not declare. */
const UNDECLARED = '*';

/** `details` keys are JSON Pointers, so this one cannot be a caller's field. */
const TRUNCATED_KEY = 'truncated';
const TRUNCATED_REASON = 'More failures are not listed';

export interface ValidationFailureReport {
  /** For the operator log: schema-owned names and fixed reasons only. */
  readonly diagnostic: string;
  /** For an authenticated caller: its own property names, bounded. */
  readonly details: Readonly<Record<string, string>>;
}

interface ReportLimit {
  readonly entries: number;
  readonly bytes: number;
}

/** Entries by key, refusing the first one that would pass either limit. */
class BoundedEntries {
  private readonly entries = new Map<string, string>();
  private bytes = 0;
  truncated = false;

  constructor(private readonly limit: ReportLimit) {}

  set(key: string, value: string): void {
    if (this.truncated) return;
    const previous = this.entries.get(key);
    const bytes =
      this.bytes +
      entryBytes(key, value) -
      (previous === undefined ? 0 : entryBytes(key, previous));
    if (
      bytes > this.limit.bytes ||
      (previous === undefined && this.entries.size === this.limit.entries)
    ) {
      this.truncated = true;
      return;
    }
    this.entries.set(key, value);
    this.bytes = bytes;
  }

  list(): readonly (readonly [string, string])[] {
    return [...this.entries];
  }
}

function entryBytes(key: string, value: string): number {
  return Buffer.byteLength(JSON.stringify([key, value]));
}

function schemasIn(value: unknown): readonly Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [value]).filter(isRecord);
}

/** The object, array and record schemas behind a union or an intersection. */
function expand(schema: Record<string, unknown>): Record<string, unknown>[] {
  const branches = [
    ...schemasIn(schema['anyOf']),
    ...schemasIn(schema['allOf']),
  ];
  return [schema, ...branches.flatMap(expand)];
}

/** What one pointer segment means to the schemas at its parent. */
function step(
  schemas: readonly Record<string, unknown>[],
  segment: string,
): { readonly name: string; readonly next: Record<string, unknown>[] } {
  const isIndex = /^\d{1,9}$/.test(segment);
  const next: Record<string, unknown>[] = [];
  let declared = false;
  for (const schema of schemas.flatMap(expand)) {
    const properties = schema['properties'];
    if (isRecord(properties) && Object.hasOwn(properties, segment)) {
      declared = true;
      next.push(...schemasIn(properties[segment]));
    }
    if (schema['type'] === 'array' && isIndex) {
      declared = true;
      const items = schema['items'];
      next.push(
        ...schemasIn(Array.isArray(items) ? items[Number(segment)] : items),
      );
    }
    // A record's keys are the caller's, but the values under them are not.
    if (isRecord(schema['patternProperties'])) {
      next.push(...schemasIn(Object.values(schema['patternProperties'])));
    }
    next.push(...schemasIn(schema['additionalProperties']));
  }
  return { name: declared ? segment : UNDECLARED, next };
}

/**
 * The pointer with every segment the schema does not declare replaced. A
 * declared name is copied from a segment equal to it, so no caller text passes.
 */
function schemaOwnedPath(schema: TSchema, pointer: string): string {
  const path: string[] = [];
  let schemas: Record<string, unknown>[] = [schema];
  for (const segment of pointer
    .slice(0, MAX_POINTER_LENGTH)
    .split('/')
    .slice(1)) {
    const { name, next } = step(
      schemas,
      segment.replaceAll('~1', '/').replaceAll('~0', '~'),
    );
    path.push(name === UNDECLARED ? UNDECLARED : segment);
    schemas = next;
  }
  return `/${path.join('/')}`;
}

/** Explains why `value` fails `schema`, within both report limits. */
export function describeValidationFailure(
  schema: TSchema,
  value: unknown,
): ValidationFailureReport {
  const logged = new BoundedEntries(DIAGNOSTIC_LIMIT);
  const returned = new BoundedEntries(DETAILS_LIMIT);
  let examined = 0;
  let unread = false;

  // `Value.Errors` is lazy: leaving the loop leaves the rest unvisited.
  for (const error of Value.Errors(schema, value)) {
    if (
      examined === MAX_EXAMINED_ERRORS ||
      (logged.truncated && returned.truncated)
    ) {
      unread = true;
      break;
    }
    examined += 1;
    const path = schemaOwnedPath(schema, error.path);
    const reason = ValueErrorType[error.type];
    // Measured with its quotes escaped, as the JSON log line writes it.
    logged.set(JSON.stringify({ path, reason }), '');
    // The caller sees its own names. A pointer too long to repeat falls back
    // to the schema-owned one instead of crowding out the other failures.
    returned.set(
      error.path.length > MAX_POINTER_LENGTH ? path : error.path || '/',
      error.message,
    );
  }

  const paths = logged.list().map(([entry]) => entry);
  const cut = (entries: BoundedEntries): boolean => entries.truncated || unread;
  return {
    diagnostic: `{"paths":[${paths.join(',')}]${cut(logged) ? ',"truncated":true' : ''}}`,
    details: {
      ...Object.fromEntries(returned.list()),
      ...(cut(returned) ? { [TRUNCATED_KEY]: TRUNCATED_REASON } : {}),
    },
  };
}
