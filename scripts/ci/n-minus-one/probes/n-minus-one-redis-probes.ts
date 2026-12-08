import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ERROR_CODES } from '@/common/errors/error-code';
import Redis from 'ioredis';
import { Pool } from 'pg';

import {
  CANDIDATE_PORT,
  COMPAT_DIR,
  DATABASE_URL,
  PREVIOUS_PORT,
  ROOT,
  USERNAME,
  check,
  docker,
  expect2xx,
  expectStatus,
  gradeRequest,
  identityKeys,
  identityKid,
  request,
  stubState,
  waitFor,
} from '../runtime/n-minus-one-runtime';
import { verifyApiKeyCacheCompatibility } from './n-minus-one-api-key-cache-probe';

export type JwksCacheMutation =
  | {
      readonly kind: 'set';
      readonly generation: string;
      readonly entry: {
        readonly jwks: { readonly keys: readonly Record<string, unknown>[] };
        readonly freshUntil: number;
        readonly staleUntil: number;
      };
    }
  | { readonly kind: 'delete' };

export function mutateCandidateJwksCache(
  organizationId: string,
  configVersion: string,
  mutation: JwksCacheMutation,
): void {
  const args = [
    'exec',
    '--env',
    `AIHUB_COMPAT_OPERATION=${mutation.kind}`,
    '--env',
    `AIHUB_COMPAT_ORGANIZATION_ID=${organizationId}`,
    '--env',
    `AIHUB_COMPAT_CONFIG_VERSION=${configVersion}`,
  ];
  if (mutation.kind === 'set') {
    args.push(
      '--env',
      `AIHUB_COMPAT_GENERATION=${mutation.generation}`,
      '--env',
      `AIHUB_COMPAT_JWKS_ENTRY=${Buffer.from(JSON.stringify(mutation.entry)).toString('base64')}`,
    );
  }
  args.push(
    'aihub-compat-candidate',
    'node',
    '--input-type=commonjs',
    '-e',
    `void (async () => {
      const { RedisIdentityStore } = (() => { try { return require('./dist/modules/identity/shared/infrastructure/redis/redis-identity.store.js'); } catch { return require('./dist/modules/identity/shared/infrastructure/redis-identity.store.js'); } })();
      const { readFileSync } = require('node:fs');
      const Redis = require('ioredis');
      const redisConfig = JSON.parse(readFileSync(process.env.AIHUB_RUNTIME_CONNECTION_SECRETS_FILE, 'utf8')).redis;
      const redisUrl = redisConfig.url;
      const hmacKey = redisConfig.identity_cache_hmac_key === undefined ? undefined : Buffer.from(redisConfig.identity_cache_hmac_key, 'base64url');
      const client = new Redis(redisUrl, { lazyConnect: true, enableOfflineQueue: false });
      client.on('error', () => {});
      await client.connect();
      const cache = new RedisIdentityStore('', client, hmacKey);
      try {
        if (process.env.AIHUB_COMPAT_OPERATION === 'delete') {
          await cache.deleteJwks(
            process.env.AIHUB_COMPAT_ORGANIZATION_ID,
            process.env.AIHUB_COMPAT_CONFIG_VERSION,
          );
        } else {
          await cache.setJwks(
            process.env.AIHUB_COMPAT_ORGANIZATION_ID,
            process.env.AIHUB_COMPAT_CONFIG_VERSION,
            process.env.AIHUB_COMPAT_GENERATION,
            JSON.parse(Buffer.from(process.env.AIHUB_COMPAT_JWKS_ENTRY, 'base64').toString('utf8')),
          );
          const readBack = await cache.getJwks(process.env.AIHUB_COMPAT_ORGANIZATION_ID, process.env.AIHUB_COMPAT_CONFIG_VERSION);
          if (!readBack.entry || readBack.generation !== process.env.AIHUB_COMPAT_GENERATION) throw new Error('candidate JWKS cache fixture cannot be read');
          const redisKey = 'aihub:v1:jwks:' + process.env.AIHUB_COMPAT_ORGANIZATION_ID + ':' + process.env.AIHUB_COMPAT_CONFIG_VERSION + ':' + process.env.AIHUB_COMPAT_GENERATION;
          const stored = await client.get(redisKey);
          if (hmacKey === undefined ? stored !== null : stored === null) throw new Error('JWKS cache key configuration mismatch');
        }
      } finally {
        await cache.onModuleDestroy();
      }
    })().catch((error) => {
      process.stderr.write(error instanceof Error ? error.message : 'candidate JWKS cache operation failed');
      process.exitCode = 1;
    });`,
  );
  docker(args);
}

export async function verifyRedisCompatibility(input: {
  readonly database: Pool;
  readonly redis: Redis;
  readonly organizationId: string;
  readonly userToken: string;
  readonly candidateHasIdentityCacheHmacKey: boolean;
  readonly report: string[];
  readonly previousSha: string;
}): Promise<void> {
  const {
    database,
    redis,
    organizationId,
    userToken,
    candidateHasIdentityCacheHmacKey,
    report,
    previousSha,
  } = input;
  const apiKeyResponse = await request(
    CANDIDATE_PORT,
    'POST',
    `/v1/organizations/${organizationId}/api-keys`,
    {
      token: userToken,
      body: {
        name: 'N-1 compatibility key',
        scopes: ['writing.grade'],
        allowed_environments: ['production'],
      },
    },
  );
  expectStatus(apiKeyResponse, 201, 'candidate API-key write');
  const keyData = apiKeyResponse.body?.['data'] as
    | Record<string, unknown>
    | undefined;
  check(
    typeof keyData?.['api_key'] === 'string' &&
      typeof keyData['id'] === 'string',
    'candidate API-key response is incomplete',
  );
  const apiKey = keyData['api_key'];
  const apiKeyId = keyData['id'];

  const issuerA = 'https://customer.compat.invalid';
  const identityA = identityKeys();
  const publicKeysFile = join(COMPAT_DIR, `jwks-${organizationId}.json`);
  writeFileSync(publicKeysFile, JSON.stringify(identityA.jwks));
  const identitySetup = execFileSync(
    process.execPath,
    [
      'scripts/cli/cli.mjs',
      'identity:set',
      '--actor',
      USERNAME,
      '--target',
      'production',
      '--org',
      organizationId,
      '--issuer',
      issuerA,
      '--public-keys-file',
      publicKeysFile,
      '--allowed-algorithms',
      'RS256',
      '--max-assertion-ttl-seconds',
      '300',
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL,
        CONTROL_PLANE_DATABASE_URL: DATABASE_URL,
        REDIS_URL: 'redis://127.0.0.1:6379/0',
      },
    },
  );
  check(
    identitySetup.trim() === organizationId,
    'candidate operator JWKS provisioning returned an unexpected result',
  );
  const configVersionResult = await database.query<{
    configVersion: string;
  }>(
    `SELECT jwks_cache_version::text AS "configVersion"
       FROM organization_identity_configs WHERE organization_id = $1`,
    [organizationId],
  );
  const configVersion = configVersionResult.rows[0]?.configVersion;
  check(configVersion !== undefined, 'candidate JWKS config was not persisted');
  const generationKey = `aihub:v1:jwks-generation:${organizationId}`;
  const initialGeneration = (await redis.get(generationKey)) ?? '0';
  const initialJwksCacheKey = `aihub:v1:jwks:${organizationId}:${configVersion}:${initialGeneration}`;
  const initialJwksEntry = {
    jwks: identityA.jwks,
    freshUntil: Date.now() + 15 * 60_000,
    staleUntil: Date.now() + 24 * 60 * 60_000,
  };
  if (candidateHasIdentityCacheHmacKey) {
    const remoteConfigFixture = await database.query(
      `UPDATE organization_identity_configs
         SET jwks_url = $2, public_keys_jwks = NULL
         WHERE organization_id = $1`,
      [organizationId, 'https://jwks.ci-boot.invalid/keys'],
    );
    check(
      remoteConfigFixture.rowCount === 1,
      'could not configure the cache-only JWKS fixture',
    );
    const configFixture = await database.query<{
      organizationId: string;
      jwksCacheVersion: string;
      jwksUrl: string;
      publicKeysJwks: unknown;
      status: string;
    }>(
      `SELECT organization_id AS "organizationId", issuer, jwks_url AS "jwksUrl",
              public_keys_jwks AS "publicKeysJwks", allowed_algorithms AS "allowedAlgorithms",
              max_assertion_ttl_seconds AS "maxAssertionTtlSeconds", status,
              jwks_cache_version::text AS "jwksCacheVersion"
         FROM organization_identity_configs WHERE organization_id = $1`,
      [organizationId],
    );
    const fixture = configFixture.rows[0];
    check(
      fixture?.organizationId === organizationId &&
        fixture?.jwksCacheVersion === configVersion &&
        fixture?.jwksUrl === 'https://jwks.ci-boot.invalid/keys' &&
        fixture?.publicKeysJwks === null &&
        fixture?.status === 'active',
      'JWKS identity configuration fixture is invalid',
    );
    // The production resolver blocks loopback fixtures; seed through the candidate adapter and require N-1 to read this value without a fetch fallback.
    mutateCandidateJwksCache(organizationId, configVersion, {
      kind: 'set',
      generation: initialGeneration,
      entry: initialJwksEntry,
    });
    check(
      (await redis.get(initialJwksCacheKey)) !== null,
      'candidate JWKS cache fixture was not stored in Redis',
    );
  }
  // Assertions are single-use (#1867/#175), so every request mints its own.
  const signA = () => identityA.signAssertion(issuerA, identityKid(identityA));
  const gradeBody = {
    question: gradeRequest.question,
    chart_type: gradeRequest.topic,
    essay: gradeRequest.essay,
    image_url: gradeRequest.url,
  };
  const gradeKey = `compat-grade-${randomUUID()}`;
  const candidateGrade = await request(
    CANDIDATE_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signA(),
      idempotencyKey: gradeKey,
      body: gradeBody,
    },
  );
  const gradeError = candidateGrade.body?.['error'];
  if (
    typeof gradeError === 'object' &&
    gradeError !== null &&
    'code' in gradeError
  ) {
    const code = gradeError.code;
    if (
      typeof code === 'string' &&
      ERROR_CODES.some((known) => known === code)
    ) {
      check(candidateGrade.status < 400, `candidate grade: ${code}`);
    }
  }
  if (
    candidateGrade.status === 403 &&
    typeof gradeError === 'object' &&
    gradeError !== null
  ) {
    const message = (gradeError as { message?: unknown }).message;
    for (const known of [
      'API key is not authorized for this operation',
      'Organization is not active',
      'API key is not allowed in this environment',
      'Request host is not bound to an AIHUB environment',
    ]) {
      check(message !== known, `candidate grade authorization: ${known}`);
    }
  }
  expect2xx(candidateGrade, 'candidate grade and usage write');

  if (candidateHasIdentityCacheHmacKey) {
    const serializedJwks = await redis.get(initialJwksCacheKey);
    check(
      serializedJwks !== null,
      'candidate-format JWKS cache fixture was not persisted by the identity cache adapter',
    );
    if (serializedJwks !== null) {
      const envelope = JSON.parse(serializedJwks) as {
        version?: unknown;
        kind?: unknown;
        data?: { freshUntil?: unknown; staleUntil?: unknown };
        mac?: unknown;
      };
      const jwksTtl = await redis.pttl(initialJwksCacheKey);
      check(
        envelope.version === 1 &&
          envelope.kind === 'jwks' &&
          typeof envelope.mac === 'string' &&
          envelope.data !== undefined &&
          typeof envelope.data.freshUntil === 'number' &&
          typeof envelope.data.staleUntil === 'number' &&
          envelope.data.staleUntil > envelope.data.freshUntil &&
          envelope.data.staleUntil > Date.now() &&
          jwksTtl > 0 &&
          jwksTtl <= envelope.data.staleUntil - Date.now() + 1_000,
        'authenticated JWKS cache freshness or stale authority bounds are invalid',
      );
    }
  } else {
    check(
      (await redis.get(initialJwksCacheKey)) === null,
      'keyless candidate wrote a shared JWKS cache entry',
    );
  }

  const keyCacheKey = await verifyApiKeyCacheCompatibility({
    database,
    redis,
    apiKey,
    apiKeyId,
    organizationId,
    signAssertion: () =>
      identityA.signAssertion(issuerA, identityKid(identityA)),
    gradeKey,
    gradeBody,
    previousSha,
    report,
  });

  const identityB = identityA.rotate();
  if (candidateHasIdentityCacheHmacKey) {
    const generationBefore = await redis.get(generationKey);
    mutateCandidateJwksCache(organizationId, configVersion, { kind: 'delete' });
    const generationAfter = await redis.get(generationKey);
    check(
      generationBefore !== generationAfter && generationAfter !== null,
      'candidate JWKS invalidation did not advance the shared generation',
    );
    check(
      (await redis.get(initialJwksCacheKey)) === null,
      'candidate JWKS invalidation left the previous-generation Redis entry',
    );
    const rotatedJwksEntry = {
      jwks: identityB.jwks,
      freshUntil: Date.now() + 15 * 60_000,
      staleUntil: Date.now() + 24 * 60 * 60_000,
    };
    mutateCandidateJwksCache(organizationId, configVersion, {
      kind: 'set',
      generation: generationAfter,
      entry: rotatedJwksEntry,
    });
  } else {
    const rotatedKeysFile = join(
      COMPAT_DIR,
      `jwks-rotated-${organizationId}.json`,
    );
    writeFileSync(rotatedKeysFile, JSON.stringify(identityB.jwks));
    const identityRotation = execFileSync(
      process.execPath,
      [
        'scripts/cli/cli.mjs',
        'identity:set',
        '--actor',
        USERNAME,
        '--target',
        'production',
        '--org',
        organizationId,
        '--issuer',
        issuerA,
        '--public-keys-file',
        rotatedKeysFile,
        '--allowed-algorithms',
        'RS256',
        '--max-assertion-ttl-seconds',
        '300',
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          DATABASE_URL,
          CONTROL_PLANE_DATABASE_URL: DATABASE_URL,
          REDIS_URL: 'redis://127.0.0.1:6379/0',
        },
      },
    );
    check(
      identityRotation.trim() === organizationId,
      'candidate operator JWKS rotation returned an unexpected result',
    );
    const rotatedConfig = await database.query<{
      configVersion: string;
    }>(
      `SELECT jwks_cache_version::text AS "configVersion"
         FROM organization_identity_configs WHERE organization_id = $1`,
      [organizationId],
    );
    check(
      rotatedConfig.rows[0]?.configVersion !== undefined &&
        rotatedConfig.rows[0].configVersion !== configVersion,
      'keyless operator JWKS rotation did not advance the config version',
    );
    check(
      (await redis.get(initialJwksCacheKey)) === null,
      'keyless candidate wrote a shared JWKS cache entry after rotation',
    );
  }
  const staleAssertion = await request(
    PREVIOUS_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signA(),
      idempotencyKey: `compat-stale-jwks-${randomUUID()}`,
      body: gradeBody,
    },
  );
  expectStatus(
    staleAssertion,
    401,
    'N-1 stale JWKS rejection after generation invalidation',
  );
  const signB = () => identityB.signAssertion(issuerA, identityKid(identityB));
  report.push(
    candidateHasIdentityCacheHmacKey
      ? 'PASS: candidate JWKS generation invalidation reached the N-1 reader.'
      : 'PASS: keyless candidate bypassed Redis and the N-1 reader resolved rotated JWKS from the durable inline source.',
  );

  const beforeHold = (await stubState()).writingCalls;
  const holdResponse = await fetch('http://127.0.0.1:18080/__compat/hold', {
    method: 'POST',
  });
  check(holdResponse.ok, 'could not arm the controlled downstream request');
  const inFlight = request(
    CANDIDATE_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signB(),
      idempotencyKey: `compat-held-${randomUUID()}`,
      body: gradeBody,
    },
  );
  await waitFor(
    stubState,
    (state) => state.writingCalls > beforeHold,
    'candidate did not acquire a downstream concurrency permit',
  );
  const competing = await request(
    PREVIOUS_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signB(),
      idempotencyKey: `compat-competing-${randomUUID()}`,
      body: gradeBody,
    },
  );
  expectStatus(competing, 429, 'N-1 shared concurrency denial');
  await fetch('http://127.0.0.1:18080/__compat/release', { method: 'POST' });
  expect2xx(await inFlight, 'candidate concurrency lease release');
  const afterRelease = await request(
    PREVIOUS_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signB(),
      idempotencyKey: `compat-after-release-${randomUUID()}`,
      body: gradeBody,
    },
  );
  expect2xx(
    afterRelease,
    'N-1 acquisition after candidate released concurrency permit',
  );
  report.push(
    'PASS: real Redis enforced one N/N-1 concurrency cap and admitted N-1 after candidate released its lease.',
  );

  const usage = await database.query<{ count: string }>(
    'SELECT COALESCE(sum(billable_requests), 0)::text AS count FROM usage_records WHERE organization_id = $1',
    [organizationId],
  );
  const usageCount = Number(usage.rows[0]?.count ?? 0);
  check(
    usageCount === 3,
    'candidate and N-1 did not persist the expected usage records',
  );
  const month = new Date().toISOString().slice(0, 7);
  await redis.del(`aihub:v1:quota:${organizationId}:${month}`);
  const quotaRefusal = await request(
    PREVIOUS_PORT,
    'POST',
    '/v1/ielts/writing/task1/grade',
    {
      apiKey,
      assertion: signB(),
      idempotencyKey: `compat-durable-quota-${randomUUID()}`,
      body: gradeBody,
    },
  );
  expectStatus(quotaRefusal, 429, 'N-1 durable-usage quota rebuild');
  report.push(
    'PASS: N-1 rebuilt a missing monthly quota counter from candidate-written durable usage without flushing Redis.',
  );

  const loginBody = {
    email: 'shared-auth-window@example.invalid',
    password: 'not-a-real-password',
  };
  for (let index = 0; index < 5; index += 1) {
    const response = await request(
      index % 2 === 0 ? CANDIDATE_PORT : PREVIOUS_PORT,
      'POST',
      '/v1/auth/login',
      { body: loginBody },
    );
    check(
      response.status < 500 && response.status !== 429,
      `auth window refused before the shared limit at attempt ${index + 1}`,
    );
  }
  expectStatus(
    await request(CANDIDATE_PORT, 'POST', '/v1/auth/login', {
      body: loginBody,
    }),
    429,
    'N/N-1 shared authentication rate window',
  );
  report.push(
    'PASS: authentication rate window was shared across both image revisions.',
  );

  const keyCacheTtl = await redis.pttl(keyCacheKey);
  check(
    keyCacheTtl === -2 || (keyCacheTtl > 0 && keyCacheTtl <= 60_000),
    'N-1 API-key cache exceeded its 60-second authority bound',
  );
  const revoke = await request(
    CANDIDATE_PORT,
    'DELETE',
    `/v1/organizations/${organizationId}/api-keys/${apiKeyId}`,
    { token: userToken },
  );
  expect2xx(revoke, 'candidate API-key revocation');
  check(
    (await redis.get(keyCacheKey)) === null,
    'candidate API-key revocation did not delete the shared Redis cache entry',
  );
  // Other processes retain only the original Redis deadline (ADR-0114).
  await new Promise((resolveDelay) =>
    setTimeout(resolveDelay, Math.max(0, keyCacheTtl) + 1_000),
  );
  const revokedKey = await request(
    PREVIOUS_PORT,
    'POST',
    '/v1/speaking/audio/uploads',
    {
      apiKey,
      assertion: signB(),
      body: {},
    },
  );
  expectStatus(revokedKey, 401, 'N-1 API-key cache invalidation');
  report.push(
    'PASS: candidate API-key revocation deleted Redis state and N-1 stopped authorizing the key within the existing 60-second L1 bound.',
  );
}
