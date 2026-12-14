export interface FakeRedisHashMaps {
  readonly values: Map<string, string>;
  readonly expirations: Map<string, number>;
  readonly expiresAt: Map<string, number>;
}

export interface ApiKeyFenceScriptSet {
  readonly invalidateScript: string;
  readonly fencedSetScript: string;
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
  options: ApiKeyFenceScriptSet & {
    readonly failDeletes?: boolean;
    readonly failWrites?: boolean;
  },
): Promise<number> | undefined {
  if (script === options.invalidateScript) {
    if (options.failDeletes === true)
      return Promise.reject(new Error('redis down'));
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
    if (options.failWrites === true)
      return Promise.reject(new Error('redis down'));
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

/** Minimal in-memory Redis fake shared by the identity store unit specs. */
export class FakeIdentityRedis implements FakeRedisHashMaps {
  readonly values = new Map<string, string>();
  readonly expirations = new Map<string, number>();
  readonly expiresAt = new Map<string, number>();
  getCalls = 0;
  mgetCalls = 0;
  failReads = false;
  failWrites = false;
  failDeletes = false;

  constructor(private readonly fenceScripts: ApiKeyFenceScriptSet) {}

  private pruneIfExpired(key: string): void {
    const expiresAt = this.expiresAt.get(key);
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      this.values.delete(key);
      this.expirations.delete(key);
      this.expiresAt.delete(key);
    }
  }

  get(key: string): Promise<string | null> {
    this.getCalls += 1;
    if (this.failReads) return Promise.reject(new Error('redis down'));
    this.pruneIfExpired(key);
    return Promise.resolve(this.values.get(key) ?? null);
  }

  mget(...keys: string[]): Promise<(string | null)[]> {
    this.mgetCalls += 1;
    if (this.failReads) return Promise.reject(new Error('redis down'));
    return Promise.resolve(
      keys.map((key) => {
        this.pruneIfExpired(key);
        return this.values.get(key) ?? null;
      }),
    );
  }

  set(
    key: string,
    value: string,
    _mode: 'EX',
    seconds: number,
    condition?: 'NX',
  ): Promise<'OK' | null> {
    if (this.failWrites) return Promise.reject(new Error('redis down'));
    this.pruneIfExpired(key);
    if (condition === 'NX' && this.values.has(key)) {
      return Promise.resolve(null);
    }
    this.values.set(key, value);
    this.expirations.set(key, seconds);
    this.expiresAt.set(key, Date.now() + seconds * 1_000);
    return Promise.resolve('OK');
  }

  pttl(key: string): Promise<number> {
    this.pruneIfExpired(key);
    const expiresAt = this.expiresAt.get(key);
    if (expiresAt === undefined) {
      return Promise.resolve(this.values.has(key) ? -1 : -2);
    }
    const remaining = expiresAt - Date.now();
    return Promise.resolve(remaining > 0 ? remaining : -2);
  }

  del(...keys: string[]): Promise<number> {
    if (this.failDeletes) return Promise.reject(new Error('redis down'));
    let deleted = 0;
    for (const key of keys) {
      if (this.values.delete(key)) deleted += 1;
      this.expirations.delete(key);
      this.expiresAt.delete(key);
    }
    return Promise.resolve(deleted);
  }

  incr(key: string): Promise<number> {
    const next = Number(this.values.get(key) ?? '0') + 1;
    this.values.set(key, String(next));
    return Promise.resolve(next);
  }

  eval(
    script: string,
    numberOfKeys: number,
    ...args: readonly (string | number)[]
  ): Promise<number> {
    return (
      evalApiKeyCacheFenceScript(this, script, numberOfKeys, args, {
        ...this.fenceScripts,
        failDeletes: this.failDeletes,
        failWrites: this.failWrites,
      }) ?? Promise.reject(new Error('unexpected Redis script'))
    );
  }

  expire(key: string, seconds: number): Promise<number> {
    this.expirations.set(key, seconds);
    return Promise.resolve(1);
  }

  quit(): Promise<'OK'> {
    return Promise.resolve('OK');
  }
}
