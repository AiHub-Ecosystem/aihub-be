import { connectCliRedis } from '@/cli/clients/runtime/cli-redis';
import { internalError } from '@/common/errors/app-error';
import { apiKeyLookupBudgetKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';

/**
 * The Redis identity cache prefixes a restore must drop (ADR-0263 decision
 * 5): API-key positive/miss/tombstone entries and the JWKS entries with
 * their generation fence and refresh leases. Quota, rate and BullMQ keys
 * live under other prefixes and survive.
 */
export const IDENTITY_CACHE_PURGE_PATTERNS = [
  'aihub:v1:key:*',
  'aihub:v1:jwks:*',
  'aihub:v1:jwks-generation:*',
  'aihub:v1:jwks-refresh:*',
] as const;

const IDENTITY_CACHE_SCAN_COUNT = 250;

export interface IdentityCachePurgeClient {
  scan(
    cursor: string,
    pattern: string,
  ): Promise<readonly [string, readonly string[]]>;
  del(keys: readonly string[]): Promise<number>;
  quit(): Promise<unknown>;
}

export interface IdentityCachePurgeSummary {
  readonly deleted: number;
}

interface IdentityCachePurgeInput {
  readonly redisUrl: string;
  readonly client?: IdentityCachePurgeClient;
  readonly emit?: (line: string) => void;
}

async function connectRedis(url: string): Promise<IdentityCachePurgeClient> {
  const redis = await connectCliRedis(url);

  return {
    scan: async (cursor, pattern) =>
      redis.scan(cursor, 'MATCH', pattern, 'COUNT', IDENTITY_CACHE_SCAN_COUNT),
    del: async (keys) => redis.del(...keys),
    quit: async () => {
      await redis.quit().catch(() => undefined);
      redis.disconnect();
    },
  };
}

export async function runIdentityCachePurgeCommand(
  input: IdentityCachePurgeInput,
): Promise<IdentityCachePurgeSummary> {
  if (input.redisUrl.trim().length === 0) {
    throw internalError('REDIS_URL is required');
  }

  const client = input.client ?? (await connectRedis(input.redisUrl));
  const emit = input.emit ?? console.log;
  // The uncached-lookup budget shares the `key:` prefix but is a rate
  // counter, not a cache entry; the restore keeps it (ADR-0263 decision 5).
  const lookupBudgetKey = apiKeyLookupBudgetKey();
  let deleted = 0;

  try {
    for (const pattern of IDENTITY_CACHE_PURGE_PATTERNS) {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await client.scan(cursor, pattern);
        if (!/^\d+$/.test(nextCursor)) {
          throw internalError(
            'Identity cache purge returned an invalid cursor',
          );
        }
        const purgeable = keys.filter((key) => key !== lookupBudgetKey);
        if (purgeable.length > 0) {
          deleted += await client.del(purgeable);
        }
        cursor = nextCursor;
      } while (cursor !== '0');
    }

    const summary = { deleted };
    emit(
      JSON.stringify({
        event: 'identity_cache_purge',
        deleted,
        status: 'ok',
      }),
    );
    return summary;
  } finally {
    await client.quit().catch(() => undefined);
  }
}
