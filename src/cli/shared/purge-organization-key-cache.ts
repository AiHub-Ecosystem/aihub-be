import { purgeApiKeyCache } from '@/cli/clients/runtime/cli-redis';
import type { OperatorRedisFailurePort } from '@/modules/identity/shared/application/operator-redis-failure.port';
import { reportOperatorRedisFailure } from './operator-redis-failure';

export interface PurgeOrganizationKeyCacheInput {
  readonly databaseUrl: string;
  readonly redisUrl: string | undefined;
  readonly keyHashes: readonly string[];
  readonly emit: (line: string) => void;
  readonly purge?: ((hashes: readonly string[]) => Promise<void>) | undefined;
  readonly recordRedisFailure?:
    | OperatorRedisFailurePort['recordFailure']
    | undefined;
}

/**
 * Drops every cached key of an Organization after its entitlements or terms
 * committed, because each cached record carries them. A failed or unconfigured
 * purge never reads as the act failing: it is reported with the 60-second
 * cache ceiling, and rerunning the command closes the window.
 */
export async function purgeOrganizationKeyCache(
  input: PurgeOrganizationKeyCacheInput,
): Promise<void> {
  const redisUrl = input.redisUrl?.trim() ?? '';
  if (!redisUrl) {
    input.emit(
      'REDIS_URL is unset, so API key identity cache was not purged; changes may take up to 60 seconds to take effect.',
    );
    return;
  }
  try {
    await (
      input.purge ?? (async (hashes) => purgeApiKeyCache(redisUrl, hashes))
    )(input.keyHashes);
    input.emit(
      `Purged the identity cache of ${input.keyHashes.length} API keys.`,
    );
  } catch {
    await reportOperatorRedisFailure(
      input.databaseUrl,
      'api_key_cache',
      input.emit,
      input.recordRedisFailure,
    );
    input.emit(
      'The API key identity cache was not purged; changes may take up to 60 seconds to take effect.',
    );
  }
}
