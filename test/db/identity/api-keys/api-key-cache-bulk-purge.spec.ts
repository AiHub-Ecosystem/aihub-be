import type Redis from 'ioredis';
import type { Pool } from 'pg';

import { purgeApiKeyCache } from '@/cli/clients/runtime/cli-redis';
import { AppError } from '@/common/errors/app-error';
import { ApiKeyAuthenticator } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator';
import {
  API_KEY_LOOKUP_BUDGET_BURST,
  API_KEY_LOOKUP_BUDGET_PER_SECOND,
  apiKeyCacheKey,
  apiKeyCacheMissKey,
  apiKeyCacheTombstoneKey,
  apiKeyLookupBudgetKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { hashApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { RedisAuthFailureCounter } from '@/modules/identity/shared/infrastructure/redis/redis-auth-failure-counter';
import { IoredisIdentityClient } from '@/modules/identity/shared/infrastructure/redis/redis-identity-client';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis/redis-identity.store';

import {
  createTestPool,
  resetIdentityTables,
  sandboxTestRedisUrl,
  testDatabaseUrl,
} from '../../shared/database';
import { openFlushedSandboxRedis } from '../../shared/fixtures/flushed-sandbox-redis';

const HMAC_KEY = Buffer.alloc(32, 76);
const KEY_COUNT = 500;
const ORGANIZATION_ID = 'org_bulk_purge';

interface BulkKey {
  readonly raw: string;
  readonly hash: string;
}

// base36 secrets stay inside the base62 format and keep all 500 keys distinct.
function bulkKeys(count: number): readonly BulkKey[] {
  return Array.from({ length: count }, (_, index) => {
    const raw = `aihub_sk_${index.toString(36).padStart(43, '0')}`;
    return { raw, hash: hashApiKey(raw) };
  });
}

/**
 * Wraps the real lane PostgreSQL client so every repository lookup query that
 * actually reaches PostgreSQL is counted, without replacing the repository.
 * `attempted` counts budget-admitted lookups (queries issued to Prisma);
 * `executed` counts the ones PostgreSQL actually answered before the pool
 * refused a connection.
 */
function countingLookups(client: IdentityFixtureClient): {
  readonly client: IdentityFixtureClient;
  counts: () => { readonly attempted: number; readonly executed: number };
} {
  let attempted = 0;
  let executed = 0;
  const proxy = new Proxy(client, {
    get(target, property) {
      if (property === '$queryRawUnsafe') {
        return async (text: string, ...values: unknown[]) => {
          const counts = text.includes('FROM api_keys AS api_key');
          if (counts) attempted += 1;
          const raw = Reflect.get(target, property, target) as (
            text: string,
            ...values: unknown[]
          ) => Promise<unknown>;
          const result = await raw.call(target, text, ...values);
          if (counts) executed += 1;
          return result;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return {
    client: proxy,
    counts: () => ({ attempted, executed }),
  };
}

async function seedOrganizationAndKeys(
  pool: Pool,
  keys: readonly BulkKey[],
): Promise<void> {
  const seed = await pool.connect();
  try {
    await seed.query('BEGIN');
    await seed.query(
      `INSERT INTO organizations (id, name, status, entitlements)
       VALUES ($1, 'Bulk purge org', 'active', ARRAY['writing'])`,
      [ORGANIZATION_ID],
    );
    for (const [index, entry] of keys.entries()) {
      await seed.query(
        `INSERT INTO api_keys
           (id, organization_id, key_hash, key_prefix, name, scopes,
            allowed_environments, status)
         VALUES ($1, $2, decode($3, 'hex'), $4, $5, $6, $7, 'active')`,
        [
          `ak_bulk_${index}`,
          ORGANIZATION_ID,
          entry.hash,
          entry.raw.slice(0, 12),
          `bulk-${index}`,
          ['writing.grade'],
          ['production'],
        ],
      );
    }
    await seed.query('COMMIT');
  } catch (error) {
    await seed.query('ROLLBACK');
    throw error;
  } finally {
    seed.release();
  }
}

let pool: Pool;
let identityClient: IdentityFixtureClient;
let redis: Redis;
let readerA: Redis;
let readerB: Redis;

beforeAll(async () => {
  pool = createTestPool();
  identityClient = createPostgresIdentityClient(testDatabaseUrl());
  redis = await openFlushedSandboxRedis();
  readerA = redis.duplicate({ enableOfflineQueue: true });
  readerB = redis.duplicate({ enableOfflineQueue: true });
  await Promise.all([readerA.ping(), readerB.ping()]);
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await redis.flushdb();
});

afterAll(async () => {
  await readerA.quit();
  await readerB.quit();
  await redis.quit();
  await identityClient.close();
  await pool.end();
});

describe('API-key cache purge of 500 keys', () => {
  it('drops every cached key and bounds cold-cache PostgreSQL lookups to 50 + 100 * t across instances', async () => {
    const keys = bulkKeys(KEY_COUNT);
    const hashes = keys.map((entry) => entry.hash);
    await seedOrganizationAndKeys(pool, keys);
    const warmStore = new RedisIdentityStore(
      '',
      new IoredisIdentityClient(redis),
      HMAC_KEY,
    );
    const freshUntil = Date.now() + 60_000;
    for (const [index, entry] of keys.entries()) {
      await warmStore.set(
        entry.hash,
        {
          organizationId: ORGANIZATION_ID,
          apiKeyId: `ak_bulk_${index}`,
          organizationStatus: 'active',
          status: 'active',
          scopes: ['writing.grade'],
          entitlements: ['writing'],
          allowedEnvironments: ['production'],
          expiresAt: null,
          rateLimitRpm: 600,
          maxConcurrent: 20,
          monthlyRequestQuota: null,
          hardStopOnQuota: false,
        },
        {
          freshUntil,
          invalidationSequence: 0,
        },
      );
    }
    const cached = await redis.mget(hashes.map(apiKeyCacheKey));
    expect(cached.every((value) => value !== null)).toBe(true);

    await purgeApiKeyCache(sandboxTestRedisUrl(), hashes);

    const recordsAfterPurge = await redis.mget(
      hashes.flatMap((hash) => [
        apiKeyCacheKey(hash),
        apiKeyCacheMissKey(hash),
      ]),
    );
    expect(recordsAfterPurge.every((value) => value === null)).toBe(true);
    const tombstones = await redis.mget(hashes.map(apiKeyCacheTombstoneKey));
    expect(tombstones.every((value) => value === '1')).toBe(true);

    const counting = countingLookups(identityClient);
    const repository = new PostgresApiKeyRepository(
      counting.client,
      identityClient,
    );
    const authenticators = [readerA, readerB].map((client) => {
      const store = new RedisIdentityStore(
        '',
        new IoredisIdentityClient(client),
        HMAC_KEY,
      );
      // Each reader has its own counter client; the token bucket lives in
      // Redis, so both share the deployment-wide lookup budget.
      const failureCounter = new RedisAuthFailureCounter(
        sandboxTestRedisUrl(),
        new IoredisIdentityClient(client),
      );
      return new ApiKeyAuthenticator(repository, store, failureCounter);
    });

    const startedAt = Date.now();
    let admitted = 0;
    let refusals = 0;
    const unexpectedErrors: unknown[] = [];
    const refusalsSeen: Array<{
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly retryAfterMs: number | undefined;
    }> = [];
    await Promise.all(
      keys.map(async (entry, index) => {
        const authenticator = authenticators[index % authenticators.length];
        if (authenticator === undefined) return;
        try {
          await authenticator.authenticate({
            value: entry.raw,
            environment: 'production',
            clientIp: '198.51.100.20',
          });
          admitted += 1;
        } catch (error) {
          if (!(error instanceof AppError)) {
            unexpectedErrors.push(error);
            return;
          }
          refusals += 1;
          refusalsSeen.push({
            code: error.code,
            message: error.message,
            retryable: error.retryable,
            retryAfterMs: error.retryAfterMs,
          });
        }
      }),
    );
    const elapsedSeconds = (Date.now() - startedAt) / 1_000;
    const { attempted, executed } = counting.counts();
    const budgetRefusals = refusalsSeen.filter(
      (refusal) =>
        refusal.code === 'RATE_LIMITED' &&
        refusal.message === 'Too many API-key lookups',
    );
    const databaseRefusals = refusalsSeen.filter(
      (refusal) => refusal.code === 'DATABASE_UNAVAILABLE',
    );

    expect(unexpectedErrors).toEqual([]);
    expect(admitted + refusals).toBe(KEY_COUNT);
    // Only budget-admitted keys issue a repository query, and every query
    // PostgreSQL answers authenticates its key.
    expect(attempted).toBe(admitted + databaseRefusals.length);
    expect(executed).toBe(admitted);
    expect(admitted).toBeGreaterThan(0);
    expect(budgetRefusals.length).toBeGreaterThan(0);
    expect(budgetRefusals.length + databaseRefusals.length).toBe(refusals);
    expect(databaseRefusals.every((refusal) => refusal.retryable)).toBe(true);
    expect(
      budgetRefusals.every(
        (refusal) => refusal.retryable && (refusal.retryAfterMs ?? 0) > 0,
      ),
    ).toBe(true);
    // A 500-key purge cannot turn into a 500-lookup stampede: the shared
    // token bucket admits the burst and then 100 lookups per second.
    expect(attempted).toBeLessThanOrEqual(
      API_KEY_LOOKUP_BUDGET_BURST +
        API_KEY_LOOKUP_BUDGET_PER_SECOND * (elapsedSeconds + 0.1),
    );
    expect(executed).toBeLessThanOrEqual(attempted);
    expect(await redis.exists(apiKeyLookupBudgetKey())).toBe(1);
  });
});
