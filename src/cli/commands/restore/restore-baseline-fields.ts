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

/** Billing adjustment targets use Date.parse validation and retain their stored text. */
function billingAdjustmentTimestamp(value: unknown, field: string): string {
  const parsed = text(value, field);
  if (Number.isNaN(Date.parse(parsed))) invalid(field);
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

/** Rows that must stay within a documented capture bound. */
export function boundedRows<T>(
  value: unknown,
  field: string,
  read: (entry: unknown) => T,
  limit: number,
): readonly T[] {
  const parsed = rows(value, field, read);
  if (parsed.length > limit) invalid(field);
  return parsed;
}

export function inventory<T>(
  value: unknown,
  field: string,
  read: (entry: unknown) => T,
  /** The documented bound for this section, from RESTORE_BASELINE_LIMITS. */
  limit?: number,
): RestoreInventory<T> {
  const entry = record(value, field);
  const total = count(entry['total'], `${field}.total`);
  const parsed = rows(entry['rows'], `${field}.rows`, read);
  if (parsed.length > total) invalid(`${field}.rows`);
  // A hand-edited baseline may not exceed the capture bound; a total above it
  // is still allowed because it is the explicit truncated tail.
  if (limit !== undefined && parsed.length > limit) invalid(`${field}.rows`);
  if (typeof entry['truncated'] !== 'boolean') invalid(`${field}`);
  // A section shorter than its total must say it is truncated; a sampled one
  // may also carry an unknown tail, which stays explicit in `truncated`.
  if (parsed.length < total && !entry['truncated']) invalid(`${field}`);
  const truncated = entry['truncated'];
  return { total, rows: parsed, truncated };
}

/**
 * The stored `corrects` target, validated strictly: either a non-empty list of
 * request ids or a period with two ISO instants in order. It is non-secret
 * evidence, so no other shape is accepted from a baseline file.
 */
export function billingAdjustmentTarget(value: unknown): unknown {
  const entry = record(value, 'billing.adjustments.corrects');
  const requestIds = entry['request_ids'];
  if (requestIds !== undefined) {
    const ids = rows(
      requestIds,
      'billing.adjustments.corrects.request_ids',
      (item) => text(item, 'billing.adjustments.corrects.request_ids'),
    );
    if (ids.length === 0) invalid('billing.adjustments.corrects.request_ids');
    return { request_ids: ids };
  }
  const period = record(entry['period'], 'billing.adjustments.corrects.period');
  const from = billingAdjustmentTimestamp(
    period['from'],
    'billing.adjustments.corrects.period.from',
  );
  const to = billingAdjustmentTimestamp(
    period['to'],
    'billing.adjustments.corrects.period.to',
  );
  if (Date.parse(from) >= Date.parse(to)) {
    invalid('billing.adjustments.corrects.period');
  }
  return { period: { from, to } };
}
