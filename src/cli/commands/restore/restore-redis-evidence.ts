import { isUsableCount } from '@/common/counts/is-usable-count';
import { internalError } from '@/common/errors/app-error';
import { quotaKeyForMonth } from '@/modules/metering/public/quota-counter';
import type { RestoreQuotaCounter } from './restore-baseline';

/**
 * The Redis half of the restore evidence (#2440): the surviving quota
 * counters and the Sandbox allowance as admission reads it. Redis is never
 * the durable source; these reads only prove what survived the restore.
 */
export interface RestoreRedisClient {
  scan(
    cursor: string,
    match: 'MATCH',
    pattern: string,
    count: 'COUNT',
    size: number,
  ): Promise<readonly [string, readonly string[]]>;
  mget(keys: readonly string[]): Promise<readonly (string | null)[]>;
  get(key: string): Promise<string | null>;
  /** Writes a counter with its TTL; only apply calls it, and only to raise. */
  set(
    key: string,
    value: string,
    mode: 'EX',
    seconds: number,
  ): Promise<unknown>;
  /** Runs the raise-only compare-and-set script; apply is its only caller. */
  eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number>;
  quit(): Promise<unknown>;
}

const QUOTA_PREFIX = 'aihub:v1:quota:';
const SCAN_COUNT = 250;
const QUOTA_KEY = /^aihub:v1:quota:(.+):(\d{4}-(?:0[1-9]|1[0-2]))$/;

/**
 * Every surviving quota counter, in key order. A key outside the counter
 * shape or holding a non-count value fails the capture: a half-read counter
 * would become a wrong baseline.
 */
export async function readQuotaCounters(
  client: RestoreRedisClient,
): Promise<readonly RestoreQuotaCounter[]> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await client.scan(
      cursor,
      'MATCH',
      `${QUOTA_PREFIX}*`,
      'COUNT',
      SCAN_COUNT,
    );
    if (!/^\d+$/.test(next)) {
      throw internalError('quota counter scan returned an invalid cursor');
    }
    keys.push(...batch);
    cursor = next;
  } while (cursor !== '0');
  if (keys.length === 0) return [];

  const values = await client.mget(keys);
  if (values.length !== keys.length) {
    throw internalError('quota counter read is incomplete');
  }
  const counters: RestoreQuotaCounter[] = [];
  for (const [index, key] of keys.entries()) {
    const parsed = QUOTA_KEY.exec(key);
    if (parsed === null) {
      throw internalError('quota counter key is invalid');
    }
    const value = values[index];
    if (value === null || value === undefined) continue;
    const count = Number(value);
    if (!/^(0|[1-9]\d*)$/.test(value) || !isUsableCount(count)) {
      throw internalError('quota counter value is invalid');
    }
    counters.push({
      organizationId: parsed[1] ?? '',
      month: parsed[2] ?? '',
      count,
    });
  }
  return counters.sort((left, right) =>
    `${left.organizationId}:${left.month}` <
    `${right.organizationId}:${right.month}`
      ? -1
      : 1,
  );
}

/** A missing counter is not zero: the caller keeps `null` distinct. */
export async function readCounterOrNull(
  client: Pick<RestoreRedisClient, 'get'>,
  organizationId: string,
  month: string,
): Promise<number | null> {
  const value = await client.get(quotaKeyForMonth(organizationId, month));
  if (value === null) return null;
  const count = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value) || !isUsableCount(count)) {
    throw internalError('quota counter value is invalid');
  }
  return count;
}
