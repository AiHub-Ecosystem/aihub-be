import { isRecord } from '@/common/is-record';
import {
  RestoreBaselineError,
  type RestoreInventory,
} from './restore-baseline';

/** Shared field validators for the baseline document and its row readers. */

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const MONTH_DAY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

export function invalid(detail: string): never {
  throw new RestoreBaselineError(
    'RESTORE_BASELINE_INVALID',
    `restore baseline is invalid: ${detail}`,
  );
}

export function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(field);
  return value;
}

export function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) invalid(field);
  return value;
}

export function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(field);
  return value;
}

export function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(field);
  }
  return value;
}

export function signed(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(field);
  return value;
}

export function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    invalid(field);
  }
  return value as T;
}

export function timestamp(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (!ISO_UTC.test(parsed) || Number.isNaN(Date.parse(parsed))) invalid(field);
  return parsed;
}

export function month(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (!MONTH.test(parsed)) invalid(field);
  return parsed;
}

export function monthDay(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (!MONTH_DAY.test(parsed)) invalid(field);
  return parsed;
}

export function rows<T>(
  value: unknown,
  field: string,
  read: (entry: unknown) => T,
): readonly T[] {
  return array(value, field).map(read);
}

export function inventory<T>(
  value: unknown,
  field: string,
  read: (entry: unknown) => T,
): RestoreInventory<T> {
  const entry = record(value, field);
  const total = count(entry['total'], `${field}.total`);
  const parsed = rows(entry['rows'], `${field}.rows`, read);
  if (parsed.length > total) invalid(`${field}.rows`);
  if (typeof entry['truncated'] !== 'boolean') invalid(`${field}`);
  // A section shorter than its total must say it is truncated; a sampled one
  // may also carry an unknown tail, which stays explicit in `truncated`.
  if (parsed.length < total && !entry['truncated']) invalid(`${field}`);
  const truncated = entry['truncated'];
  return { total, rows: parsed, truncated };
}
