export function shortenedTtl(maxTtl: number): number {
  const random = Math.min(0.999_999_999, Math.max(0, Math.random()));
  return Math.floor(maxTtl * (0.5 + random * 0.5));
}

/** Inserts as newest and evicts the oldest entry past `limit`, returning it. */
export function putBounded<K, V>(
  entries: Map<K, V>,
  key: K,
  value: V,
  limit: number,
): readonly [K, V] | undefined {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size <= limit) return undefined;
  const oldest = entries.entries().next().value;
  if (oldest !== undefined) entries.delete(oldest[0]);
  return oldest;
}
