export interface FakeRedisHashMaps {
  readonly values: Map<string, string>;
  readonly expirations: Map<string, number>;
  readonly expiresAt: Map<string, number>;
}

/**
 * Emulates the two API-key cache fence Lua scripts against in-memory maps
 * for unit specs. Returns `undefined` when `script` is not one of them.
 */
export function evalApiKeyCacheFenceScript(
  maps: FakeRedisHashMaps,
  script: string,
  numberOfKeys: number,
  args: readonly (string | number)[],
  options: {
    readonly invalidateScript: string;
    readonly fencedSetScript: string;
    readonly failDeletes?: boolean;
    readonly failWrites?: boolean;
  },
): Promise<number> | undefined {
  if (script === options.invalidateScript) {
    if (options.failDeletes) return Promise.reject(new Error('redis down'));
    const keys = args.slice(0, numberOfKeys).map(String);
    const ttlSeconds = Number(args[numberOfKeys]);
    const tombstoneValue = String(args[numberOfKeys + 1]);
    for (let i = 0; i < keys.length; i += 3) {
      for (const dropped of [keys[i] ?? '', keys[i + 1] ?? '']) {
        maps.values.delete(dropped);
        maps.expirations.delete(dropped);
        maps.expiresAt.delete(dropped);
      }
      const tombstoneKey = keys[i + 2] ?? '';
      maps.values.set(tombstoneKey, tombstoneValue);
      maps.expirations.set(tombstoneKey, ttlSeconds);
      maps.expiresAt.set(tombstoneKey, Date.now() + ttlSeconds * 1_000);
    }
    return Promise.resolve(keys.length / 3);
  }

  if (script === options.fencedSetScript && numberOfKeys === 2) {
    if (options.failWrites) return Promise.reject(new Error('redis down'));
    const recordKey = String(args[0]);
    const tombstoneKey = String(args[1]);
    const serialized = String(args[2]);
    const ttlSeconds = Number(args[3]);
    const tombstoneExpiry = maps.expiresAt.get(tombstoneKey);
    if (tombstoneExpiry !== undefined && tombstoneExpiry <= Date.now()) {
      maps.values.delete(tombstoneKey);
      maps.expiresAt.delete(tombstoneKey);
    }
    if (maps.values.has(tombstoneKey)) {
      return Promise.resolve(0);
    }
    maps.values.set(recordKey, serialized);
    maps.expirations.set(recordKey, ttlSeconds);
    maps.expiresAt.set(recordKey, Date.now() + ttlSeconds * 1_000);
    return Promise.resolve(1);
  }

  return undefined;
}
