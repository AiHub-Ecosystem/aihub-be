import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import argon2 from 'argon2';
import { Pool } from 'pg';
import { ulid } from 'ulid';

// The image holds this file without `support/`, so the value of
// `CAPACITY_RESPONSE_ID` is repeated here; the payloads spec compares them.
const CAPACITY_RESPONSE_ID = 'rsp_capacity_benchmark';

/** @typedef {{id: string, raw: string, hash: string, prefix: string}} GeneratedApiKey */
/** @typedef {{generateApiKey: (id: string) => GeneratedApiKey}} ApiKeyGeneratorModule */
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/** @param {unknown} value @returns {value is ApiKeyGeneratorModule} */
function isApiKeyGeneratorModule(value) {
  return isRecord(value) && typeof value.generateApiKey === 'function';
}

// The dist file is CommonJS: its exports live on the namespace's `default`,
// and the SWC `_export` getter hides `generateApiKey` from cjs-module-lexer,
// so the named import never resolves.
const apiKeyGeneratorModuleUrl = new URL(
  '../../../../dist/modules/identity/api-keys/application/organization-api-key-generator.js',
  import.meta.url,
);
const apiKeyModule = /** @type {{default: unknown}} */ (
  /** @type {unknown} */ (await import(apiKeyGeneratorModuleUrl.href))
).default;
if (!isApiKeyGeneratorModule(apiKeyModule)) {
  throw new Error('API key generator is unavailable');
}
const { generateApiKey } = apiKeyModule;

const databaseUrl = process.env.DATABASE_URL;
const outputDir = process.env.BENCHMARK_DATA_DIR ?? '/data';
const userCount = positiveInteger(process.env.BENCHMARK_USER_COUNT, 512);
const organizationCount = positiveInteger(
  process.env.BENCHMARK_ORGANIZATION_COUNT,
  4,
);
const usageRowsPerOrganization = positiveInteger(
  process.env.BENCHMARK_USAGE_ROWS_PER_ORGANIZATION,
  5000,
);
const seedsIsolation = process.env.BENCHMARK_PROFILE === 'isolation';
// SPEAKING_V2_MAX_RESULT_IDS, the most `response_ids` one request may list.
const aggregationIdCount = positiveInteger(
  process.env.BENCHMARK_ISOLATION_AGGREGATION_IDS,
  512,
);
const JWKS_MAX_PUBLIC_KEYS = 16;
const password = 'BenchmarkOnly!2026';

if (databaseUrl === undefined || organizationCount < 2 || userCount < 1) {
  throw new Error('invalid benchmark seed configuration');
}

/** @param {string | undefined} value @param {number} fallback */
function positiveInteger(value, fallback) {
  // Compose passes an unset variable as an empty string.
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value))
    throw new Error('benchmark count must be an integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('benchmark count must be a positive safe integer');
  }
  return parsed;
}

/** @returns {string} */
function token() {
  return randomBytes(32).toString('base64url');
}

/** @param {string} value @returns {string} */
function hash(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const now = new Date();
const expiry = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
const passwordHash = await argon2.hash(password, {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
});
/** @type {Array<{id: string, apiKey: string}>} */
const organizations = [];
/** @type {Array<{email: string, userId: string, password: string, refreshToken: string, webSessionToken: string}>} */
const users = [];
const pool = new Pool({ connectionString: databaseUrl, max: 4 });

try {
  await pool.query('BEGIN');

  for (let index = 0; index < organizationCount; index += 1) {
    const organizationId = `org_${ulid()}`;
    const apiKey = generateApiKey(`ak_${ulid()}`);
    await pool.query(
      `INSERT INTO organizations (
         id, name, status, entitlements, rate_limit_rpm, max_concurrent,
         monthly_request_quota, hard_stop_on_quota, created_at, updated_at
       ) VALUES ($1, $2, 'active', ARRAY['writing', 'speaking'],
         10000, 20, 1000000, false, $3, $3)`,
      [organizationId, `Capacity benchmark ${index + 1}`, now],
    );
    await pool.query(
      `INSERT INTO api_keys (
         id, organization_id, key_hash, key_prefix, name, scopes,
         allowed_environments, status, created_at
       ) VALUES ($1, $2, decode($3, 'hex'), $4, 'capacity benchmark',
         ARRAY['writing.grade', 'speaking.grade'], ARRAY['production'],
         'active', $5)`,
      [apiKey.id, organizationId, apiKey.hash, apiKey.prefix, now],
    );
    organizations.push({ id: organizationId, apiKey: apiKey.raw });
  }

  for (let index = 0; index < userCount; index += 1) {
    const userId = `usr_${ulid()}`;
    const email = `capacity-${String(index + 1).padStart(4, '0')}@example.invalid`;
    const refreshToken = token();
    const webSessionToken = token();
    users.push({
      email,
      userId,
      password,
      refreshToken,
      webSessionToken,
    });
    await pool.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', $3, $3)`,
      [userId, `capacity-${String(index + 1).padStart(4, '0')}`, now],
    );
    await pool.query(
      `INSERT INTO auth_identities (
         id, user_account_id, provider, canonical_email, password_hash,
         created_at, updated_at
       ) VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
      [`auth_${ulid()}`, userId, email, passwordHash, now],
    );
    await pool.query(
      `INSERT INTO refresh_tokens (
         id, family_id, user_account_id, token_hash, issued_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        `rft_${ulid()}`,
        `rfs_${ulid()}`,
        userId,
        hash(refreshToken),
        now,
        expiry,
      ],
    );
    await pool.query(
      `INSERT INTO web_sessions (
         id, user_account_id, token_hash, created_at, expires_at, last_renewed_at
       ) VALUES ($1, $2, $3, $4, $5, $4)`,
      [`wbs_${ulid()}`, userId, hash(webSessionToken), now, expiry],
    );
  }

  for (let index = 0; index < organizationCount; index += 1) {
    const organization = organizations[index];
    if (organization === undefined) throw new Error('missing benchmark org');
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, actor_id, service, operation,
         environment, outcome, http_status, billable_requests, input_tokens,
         output_tokens, total_tokens, metering_status, total_ms, downstream_ms,
         ai_processing_ms, created_at
       )
       SELECT
         'bench_' || $1 || '_' || sequence,
         $2,
         (SELECT id FROM api_keys WHERE organization_id = $2 LIMIT 1),
         'capacity-benchmark-user',
         CASE WHEN sequence % 4 < 2 THEN 'ai-writing' ELSE 'ai-speaking' END,
         CASE sequence % 4
           WHEN 0 THEN 'writing.task1.grade'
           WHEN 1 THEN 'writing.task2.grade'
           WHEN 2 THEN 'speaking.v2.question-grading'
           ELSE 'speaking.v2.part-grading'
         END,
         'production', 'success', 200, 1, 100, 100, 200,
         'complete', 2200, 2000, 1800,
         now() - (sequence * interval '5 milliseconds')
       FROM generate_series(1, $3::integer) AS sequence`,
      [index + 1, organization.id, usageRowsPerOrganization],
    );
  }

  // Part grading reads only responses the End-User owns. The load generator
  // pairs any user with any Organization, so every pair owns one.
  await pool.query(
    `INSERT INTO speaking_v2_result_ownership (
       organization_id, environment, end_user_id, kind, id
     ) SELECT organization_id, 'production', 'capacity-user-' || user_id,
       'response', $3
     FROM unnest($1::text[]) AS organization_id,
       unnest($2::text[]) AS user_id`,
    [
      organizations.map(({ id }) => id),
      users.map(({ userId }) => userId),
      CAPACITY_RESPONSE_ID,
    ],
  );

  const isolation = seedsIsolation ? await seedIsolation() : undefined;

  await pool.query('COMMIT');
  await mkdir(outputDir, { recursive: true });
  await writeFile(
    path.join(outputDir, 'credentials.json'),
    JSON.stringify({ organizations, users, isolation }),
    { mode: 0o644 },
  );
  process.stdout.write(
    `Seeded ${organizations.length} synthetic organizations, ${users.length} active MFA-disabled users, and ${organizations.length * usageRowsPerOrganization} usage rows.\n`,
  );
} catch (error) {
  await pool.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  await pool.end();
}

/**
 * One isolation Organization with `keyCount` API keys and `resultCount` owned
 * Speaking responses.
 *
 * @param {string} name @param {number} rateLimitRpm @param {number} keyCount @param {number} resultCount
 */
async function seedIsolationOrganization(
  name,
  rateLimitRpm,
  keyCount,
  resultCount,
) {
  const id = `org_${ulid()}`;
  const userId = `isolation-${name}`;
  await pool.query(
    `INSERT INTO organizations (
       id, name, status, entitlements, rate_limit_rpm, max_concurrent,
       monthly_request_quota, hard_stop_on_quota, created_at, updated_at
     ) VALUES ($1, $2, 'active', ARRAY['writing', 'speaking'],
       $3, 20, 1000000, false, $4, $4)`,
    [id, `Isolation ${name}`, rateLimitRpm, now],
  );
  const apiKeys = [];
  const apiKeyIds = [];
  for (let index = 0; index < keyCount; index += 1) {
    const apiKey = generateApiKey(`ak_${ulid()}`);
    await pool.query(
      `INSERT INTO api_keys (
         id, organization_id, key_hash, key_prefix, name, scopes,
         allowed_environments, status, created_at
       ) VALUES ($1, $2, decode($3, 'hex'), $4, 'capacity isolation',
         ARRAY['writing.grade', 'speaking.grade'], ARRAY['production'],
         'active', $5)`,
      [apiKey.id, id, apiKey.hash, apiKey.prefix, now],
    );
    apiKeys.push(apiKey.raw);
    apiKeyIds.push(apiKey.id);
  }
  const responseIds = Array.from(
    { length: resultCount },
    () => `rsp_${ulid()}`,
  );
  await pool.query(
    `INSERT INTO speaking_v2_result_ownership (
       organization_id, environment, end_user_id, kind, id
     ) SELECT $1, 'production', $2, 'response', unnest($3::text[])`,
    [id, userId, responseIds],
  );
  return { id, userId, apiKeys, apiKeyIds, responseIds };
}

async function seedIsolation() {
  const victim = await seedIsolationOrganization('victim', 10_000, 1, 3);
  const offender = await seedIsolationOrganization(
    'offender',
    10_000,
    3,
    aggregationIdCount,
  );
  // A published rate limit, so assertion abuse meets its failure budget
  // (ADR-0255 section 10) inside the stage.
  const signed = await seedIsolationOrganization('signed-offender', 600, 1, 0);
  const issuer = 'https://identity.isolation.example.invalid';
  const pairs = Array.from({ length: JWKS_MAX_PUBLIC_KEYS }, (_, index) => ({
    kid: `isolation-${index + 1}`,
    ...generateKeyPairSync('rsa', { modulusLength: 2048 }),
  }));
  // The signing key is last, so the verifier scans the whole set.
  const signing = pairs[pairs.length - 1];
  await pool.query(
    `INSERT INTO organization_identity_configs (
       organization_id, issuer, public_keys_jwks, allowed_algorithms
     ) VALUES ($1, $2, $3::jsonb, ARRAY['RS256'])`,
    [
      signed.id,
      issuer,
      JSON.stringify({
        keys: pairs.map(({ kid, publicKey }) => ({
          ...publicKey.export({ format: 'jwk' }),
          kid,
          alg: 'RS256',
          use: 'sig',
        })),
      }),
    ],
  );
  return {
    victim,
    offender,
    signedOffender: {
      ...signed,
      issuer,
      kid: signing.kid,
      privateKeyPem: signing.privateKey.export({
        type: 'pkcs8',
        format: 'pem',
      }),
    },
  };
}
