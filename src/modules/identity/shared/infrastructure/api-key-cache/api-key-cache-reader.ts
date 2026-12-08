import { isRecord } from '@/common/is-record';
import type { ApiKeyRecord } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { apiKeyRecordFromRow } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { verifyIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import { recordIdentityCacheIntegrityRejection } from '@/modules/identity/shared/infrastructure/identity-cache-integrity-metric';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';

interface ApiKeyCacheData {
  readonly type: 'record' | 'miss';
  readonly freshUntil: number;
  readonly record?: unknown;
}

function parseApiKeyCacheData(value: unknown): ApiKeyCacheData | undefined {
  if (!isRecord(value)) return undefined;
  if (
    (value['type'] !== 'record' && value['type'] !== 'miss') ||
    typeof value['freshUntil'] !== 'number' ||
    !Number.isSafeInteger(value['freshUntil']) ||
    (value['type'] === 'record' && value['record'] === undefined)
  ) {
    return undefined;
  }
  return {
    type: value['type'],
    freshUntil: value['freshUntil'],
    record: value['record'],
  };
}

async function verifyAndBoundEntry(
  client: RedisIdentityClient,
  hmacKey: Buffer,
  redisKey: string,
  serialized: string,
  expectedType: 'record' | 'miss',
): Promise<
  { readonly data: ApiKeyCacheData; readonly expiresAt: number } | undefined
> {
  const verification = verifyIdentityCacheEntry({
    key: hmacKey,
    kind: 'api_key',
    redisKey,
    serialized,
  });
  if (!verification.authenticated) {
    recordIdentityCacheIntegrityRejection('api_key');
    await client.del(redisKey);
    return undefined;
  }
  const data = parseApiKeyCacheData(verification.data);
  if (
    data === undefined ||
    data.type !== expectedType ||
    data.freshUntil <= Date.now()
  ) {
    await client.del(redisKey);
    return undefined;
  }
  const lookupStartedAt = performance.now();
  const remainingMs = Math.min(
    await client.pttl(redisKey),
    data.freshUntil - Date.now(),
  );
  if (remainingMs <= 0) {
    await client.del(redisKey);
    return undefined;
  }
  return { data, expiresAt: lookupStartedAt + remainingMs };
}

/** Verifies and bounds a signed positive API-key entry read from Redis. */
export async function readVerifiedApiKeyRecord(
  client: RedisIdentityClient,
  hmacKey: Buffer,
  cacheKey: string,
  serialized: string,
): Promise<
  { readonly record: ApiKeyRecord; readonly expiresAt: number } | undefined
> {
  const verified = await verifyAndBoundEntry(
    client,
    hmacKey,
    cacheKey,
    serialized,
    'record',
  );
  if (verified === undefined) return undefined;
  const record = apiKeyRecordFromRow(verified.data.record);
  if (record === undefined) {
    await client.del(cacheKey);
    return undefined;
  }
  return { record, expiresAt: verified.expiresAt };
}

/** Verifies and bounds a legacy signed negative API-key entry read from Redis. */
export async function readVerifiedApiKeyMiss(
  client: RedisIdentityClient,
  hmacKey: Buffer,
  missKey: string,
  serialized: string,
): Promise<{ readonly expiresAt: number } | undefined> {
  const verified = await verifyAndBoundEntry(
    client,
    hmacKey,
    missKey,
    serialized,
    'miss',
  );
  return verified === undefined ? undefined : { expiresAt: verified.expiresAt };
}
