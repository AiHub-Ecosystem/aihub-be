import { createHash } from 'node:crypto';

import Redis from 'ioredis';
import { Pool } from 'pg';

import {
  CANDIDATE_PORT,
  PREVIOUS_PORT,
  check,
  docker,
  expect2xx,
  expectStatus,
  request,
} from '../runtime/n-minus-one-runtime';

export async function verifyApiKeyCacheCompatibility(input: {
  readonly database: Pool;
  readonly redis: Redis;
  readonly apiKey: string;
  readonly apiKeyId: string;
  readonly organizationId: string;
  readonly signAssertion: () => string;
  readonly gradeKey: string;
  readonly gradeBody: Record<string, string>;
  readonly previousSha: string;
  readonly report: string[];
}): Promise<string> {
  const {
    database,
    redis,
    apiKey,
    apiKeyId,
    organizationId,
    signAssertion,
    gradeKey,
    gradeBody,
    previousSha,
    report,
  } = input;
  const apiKeyHash = createHash('sha256').update(apiKey).digest('hex');
  const keyCacheKey = `aihub:v1:key:${apiKeyHash}`;
  const keyRecord = {
    organizationId,
    apiKeyId,
    organizationStatus: 'active',
    status: 'active',
    scopes: ['writing.grade'],
    entitlements: ['writing'],
    allowedEnvironments: ['production'],
    expiresAt: null,
    rateLimitRpm: 60,
    maxConcurrent: 1,
    monthlyRequestQuota: 3,
    hardStopOnQuota: true,
  };
  for (const [container, operation] of [
    ['aihub-compat-candidate', 'set'],
    ['aihub-compat-previous', 'get'],
  ] as const) {
    docker([
      'exec',
      '--env',
      `COMPAT_HASH=${apiKeyHash}`,
      '--env',
      `COMPAT_RECORD=${Buffer.from(JSON.stringify(keyRecord)).toString('base64')}`,
      container,
      'node',
      '-e',
      `void (async () => {
        const { RedisIdentityStore } = (() => { try { return require('./dist/modules/identity/shared/infrastructure/redis/redis-identity.store.js'); } catch { return require('./dist/modules/identity/shared/infrastructure/redis-identity.store.js'); } })();
        const { readFileSync } = require('node:fs');
        const Redis = require('ioredis');
        const redisConfig = JSON.parse(readFileSync(process.env.AIHUB_RUNTIME_CONNECTION_SECRETS_FILE, 'utf8')).redis;
        const redisUrl = redisConfig.url;
        const hmacKey = typeof redisConfig.identity_cache_hmac_key === 'string' ? Buffer.from(redisConfig.identity_cache_hmac_key, 'base64url') : undefined;
        const client = new Redis(redisUrl, { lazyConnect: true, enableOfflineQueue: false });
        client.on('error', () => {});
        await client.connect();
        const store = new RedisIdentityStore('', client, hmacKey);
        const expected = JSON.parse(Buffer.from(process.env.COMPAT_RECORD, 'base64').toString('utf8'));
        try {
          const key = 'aihub:v1:key:' + process.env.COMPAT_HASH;
          if ('${operation}' === 'set') {
            await store.set(process.env.COMPAT_HASH, expected);
            const written = await client.get(key);
            if (hmacKey === undefined ? written !== null : written === null) throw new Error('API-key cache key configuration mismatch');
          } else {
            const cached = await store.get(process.env.COMPAT_HASH);
            if (hmacKey === undefined ? cached !== undefined : JSON.stringify(cached) !== JSON.stringify(expected)) throw new Error('N-1 API-key cache record mismatch');
          }
        } finally { await store.onModuleDestroy(); }
      })().catch(() => { process.stderr.write('API-key cache compatibility failed'); process.exitCode = 1; });`,
    ]);
  }
  const ttl = await redis.pttl(keyCacheKey);
  check(
    ttl === -2 || (ttl > 0 && ttl <= 60_000),
    'API-key cache freshness exceeds its 60-second authority bound',
  );

  await database.query("UPDATE api_keys SET status = 'revoked' WHERE id = $1", [
    apiKeyId,
  ]);
  try {
    expectStatus(
      await request(PREVIOUS_PORT, 'POST', '/v1/speaking/audio/uploads', {
        apiKey,
        assertion: signAssertion(),
        body: {},
      }),
      401,
      'N-1 grading-scope refusal of a Postgres-revoked key with an active candidate-written cache record',
    );
  } finally {
    await database.query(
      "UPDATE api_keys SET status = 'active' WHERE id = $1",
      [apiKeyId],
    );
  }
  report.push(
    ttl === -2
      ? `PASS: candidate and N-1 ${previousSha} bypassed Redis API-key entries while the optional integrity key was absent, and Postgres still refused the grading-scope request after revocation.`
      : `PASS: N-1 ${previousSha} read the authenticated candidate API-key cache record, and Postgres still refused a grading-scope request after revocation.`,
  );

  const oldReplay = await request(
    PREVIOUS_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signAssertion(),
      idempotencyKey: gradeKey,
      body: gradeBody,
    },
  );
  expect2xx(oldReplay, 'N-1 JWKS read and retry replay');
  // Since #2404 the candidate scopes its retry budget by environment, so the
  // N-1-written Organization window (pre-#2404 keys without the environment
  // segment) no longer feeds the candidate's pool: the same key is a fresh
  // first attempt there, one repeat stays inside the one-repeat floor, and
  // the next repeat is refused from the candidate's own window.
  const candidateFirst = await request(
    CANDIDATE_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signAssertion(),
      idempotencyKey: gradeKey,
      body: gradeBody,
    },
  );
  expect2xx(
    candidateFirst,
    'candidate first attempt on its environment-scoped pool',
  );
  const candidateRepeat = await request(
    CANDIDATE_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signAssertion(),
      idempotencyKey: gradeKey,
      body: gradeBody,
    },
  );
  expect2xx(candidateRepeat, 'candidate repeat inside the one-repeat floor');
  const retryRefusal = await request(
    CANDIDATE_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signAssertion(),
      idempotencyKey: gradeKey,
      body: gradeBody,
    },
  );
  expectStatus(retryRefusal, 429, 'environment-scoped retry-budget refusal');
  report.push(
    'PASS: N-1 replayed a request using shared JWKS state; the candidate admitted the replayed key as a first attempt on its environment-scoped retry window and refused the second same-key repeat with 429 (#2404).',
  );
  return keyCacheKey;
}
