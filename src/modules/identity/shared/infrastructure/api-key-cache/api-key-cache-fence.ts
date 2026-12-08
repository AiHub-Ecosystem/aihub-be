import { internalError } from '@/common/errors/app-error';
import { numberReply } from '@/common/redis/number-reply';
import {
  API_KEY_CACHE_TOMBSTONE_TTL_SECONDS,
  API_KEY_CACHE_TOMBSTONE_VALUE,
  apiKeyCacheKey,
  apiKeyCacheMissKey,
  apiKeyCacheTombstoneKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';

export type RedisEvalFn = (
  script: string,
  numberOfKeys: number,
  ...args: readonly (string | number)[]
) => Promise<unknown>;

// Atomic invalidation: drops record + miss keys and sets an unsigned
// presence-only tombstone for 120 s (forging a tombstone can only cause fresh
// PostgreSQL reads and can never admit a key).
export const API_KEY_CACHE_INVALIDATE_SCRIPT = `
local ttl = tonumber(ARGV[1])
local value = ARGV[2]
for i = 1, #KEYS, 3 do
  redis.call('DEL', KEYS[i], KEYS[i + 1])
  redis.call('SET', KEYS[i + 2], value, 'EX', ttl)
end
return #KEYS / 3
`;

// Atomic fenced positive write: skips the write while a tombstone exists.
export const API_KEY_CACHE_FENCED_SET_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
return 1
`;

const INVALIDATION_BATCH_SIZE = 500;

/**
 * Atomically deletes cached record and miss entries and writes a 120 s
 * tombstone for every API-key hash. Shared by the app store and operator CLI.
 */
export async function invalidateApiKeyCacheInRedis(
  evaluate: RedisEvalFn,
  keyHashes: readonly string[],
): Promise<void> {
  if (keyHashes.length === 0) return;

  for (
    let offset = 0;
    offset < keyHashes.length;
    offset += INVALIDATION_BATCH_SIZE
  ) {
    const batch = keyHashes.slice(offset, offset + INVALIDATION_BATCH_SIZE);
    const keys = batch.flatMap((hash) => [
      apiKeyCacheKey(hash),
      apiKeyCacheMissKey(hash),
      apiKeyCacheTombstoneKey(hash),
    ]);
    const invalidated = numberReply(
      await evaluate(
        API_KEY_CACHE_INVALIDATE_SCRIPT,
        keys.length,
        ...keys,
        API_KEY_CACHE_TOMBSTONE_TTL_SECONDS,
        API_KEY_CACHE_TOMBSTONE_VALUE,
      ),
    );
    if (invalidated !== batch.length) {
      throw internalError(
        'API-key cache invalidation returned an invalid result',
      );
    }
  }
}

/**
 * Writes a signed API-key cache record only when no tombstone exists in Redis.
 * Returns false when the tombstone fenced the write.
 */
export async function writeFencedApiKeyCacheEntry(
  evaluate: RedisEvalFn,
  hashHex: string,
  serialized: string,
  ttlSeconds: number,
): Promise<boolean> {
  const result = numberReply(
    await evaluate(
      API_KEY_CACHE_FENCED_SET_SCRIPT,
      2,
      apiKeyCacheKey(hashHex),
      apiKeyCacheTombstoneKey(hashHex),
      serialized,
      ttlSeconds,
    ),
  );
  if (result === 0) return false;
  if (result === 1) return true;
  throw internalError('API-key cache fenced write returned an invalid result');
}
