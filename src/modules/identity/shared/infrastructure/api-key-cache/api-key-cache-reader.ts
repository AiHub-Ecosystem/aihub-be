import { isRecord } from '@/common/is-record';
import type { ApiKeyRecord } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { apiKeyRecordFromRow } from '@/modules/identity/shared/infrastructure/api-key-cache/api-key-record-row';
import { verifyIdentityCacheEntry } from '@/modules/identity/shared/infrastructure/identity-cache-envelope';
import { recordIdentityCacheIntegrityRejection } from '@/modules/identity/shared/infrastructure/identity-cache-integrity-metric';
import type { RedisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import { recordApiKeyCacheTemporalSkew } from './api-key-cache-temporal-skew-metric';

/**
 * The cache's two clocks. Wall time only meets Redis metadata written by
 * another process; every local deadline is measured on the elapsed clock.
 */
export interface ApiKeyCacheClocks {
  readonly wallNow: () => number;
  readonly elapsedNow: () => number;
}

const TEMPORAL_SKEW_THRESHOLD_MS = 1_000;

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
  clocks: ApiKeyCacheClocks,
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
  if (data === undefined || data.type !== expectedType) {
    await client.del(redisKey);
    return undefined;
  }
  const lookupStartedAt = clocks.elapsedNow();
  const pttl = await client.pttl(redisKey);
  if (pttl <= 0) {
    // -1 (no expiry) and -2 (missing) must never become a local hit.
    await client.del(redisKey);
    return undefined;
  }
  // The signed wall-clock deadline stays the validity gate (a replayed or
  // TTL-extended entry still dies at it); PTTL alone bounds the local lease.
  const wallRemainingMs = data.freshUntil - clocks.wallNow();
  const skewMs = wallRemainingMs - pttl;
  if (skewMs > TEMPORAL_SKEW_THRESHOLD_MS) {
    recordApiKeyCacheTemporalSkew('wall_behind');
  } else if (skewMs < -TEMPORAL_SKEW_THRESHOLD_MS) {
    recordApiKeyCacheTemporalSkew('wall_ahead');
  }
  if (wallRemainingMs <= 0) {
    await client.del(redisKey);
    return undefined;
  }
  return { data, expiresAt: lookupStartedAt + pttl };
}

/** Verifies and bounds a signed positive API-key entry read from Redis. */
export async function readVerifiedApiKeyRecord(
  client: RedisIdentityClient,
  hmacKey: Buffer,
  cacheKey: string,
  serialized: string,
  clocks: ApiKeyCacheClocks,
): Promise<
  { readonly record: ApiKeyRecord; readonly expiresAt: number } | undefined
> {
  const verified = await verifyAndBoundEntry(
    client,
    hmacKey,
    cacheKey,
    serialized,
    'record',
    clocks,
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
  clocks: ApiKeyCacheClocks,
): Promise<{ readonly expiresAt: number } | undefined> {
  const verified = await verifyAndBoundEntry(
    client,
    hmacKey,
    missKey,
    serialized,
    'miss',
    clocks,
  );
  return verified === undefined ? undefined : { expiresAt: verified.expiresAt };
}
