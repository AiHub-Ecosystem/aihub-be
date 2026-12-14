import { Client } from 'pg';

import { RuntimeConnectionConfigurationError } from './runtime-connection.environment';

type RuntimeTier = 'production' | 'sandbox';
type CurrentDatabase = (databaseUrl: string) => Promise<string>;

// ADR-0017 fixes one Postgres server with a database per tier and one Redis
// with a logical database per tier; a deployment that names them otherwise
// fails here until someone records a decision (ADR-0243).
export const TIER_DATABASE: Readonly<Record<RuntimeTier, string>> = {
  production: 'aihub',
  sandbox: 'aihub_sandbox',
};
const TIER_REDIS_INDEX: Readonly<Record<RuntimeTier, number>> = {
  production: 0,
  sandbox: 1,
};
const VERIFY_TIMEOUT_MS = 5_000;

/**
 * Proves the declared Runtime tier against the connections the process will
 * use for its own tier, before any module or background worker starts.
 *
 * Only tier-owned connections are checked: the runtime database (pooled or
 * direct), the email WAL database whose replication slot is per tier, and the
 * runtime Redis. Control-plane reads, the email send budget and the shared
 * send-rate Redis reach Production data from both tiers by design (ADR-0056).
 */
export async function verifyRuntimeTier(
  env: NodeJS.ProcessEnv,
  currentDatabase: CurrentDatabase = queryCurrentDatabase,
): Promise<void> {
  const nodeEnv = env['NODE_ENV']?.trim();
  if (nodeEnv !== 'production' && nodeEnv !== 'staging') return;

  const tier = declaredTier(env['AIHUB_RUNTIME_DATABASE_SCOPE']);
  const databaseUrl = env['DATABASE_URL']?.trim();
  if (databaseUrl === undefined || databaseUrl === '') {
    throw unverifiable('DATABASE_URL is missing');
  }

  let reachedDatabase: string;
  try {
    reachedDatabase = await currentDatabase(databaseUrl);
  } catch {
    // The driver's message can carry the host and user; the cause stays out.
    throw unverifiable('the database did not answer');
  }
  assertSame(tier, 'database', TIER_DATABASE[tier], reachedDatabase);

  // A replication connection cannot sit behind the pooler, so the database in
  // its URL is the one the slot is created in.
  const emailWalUrl = env['AIHUB_EMAIL_WAL_DATABASE_URL']?.trim();
  if (emailWalUrl !== undefined && emailWalUrl !== '') {
    assertSame(
      tier,
      'email WAL database',
      TIER_DATABASE[tier],
      decodeURIComponent(parseUrl(emailWalUrl, 'email WAL').pathname.slice(1)),
    );
  }

  const redisUrl = env['REDIS_URL']?.trim();
  if (redisUrl !== undefined && redisUrl !== '') {
    const index = parseUrl(redisUrl, 'Redis').pathname.slice(1);
    assertSame(
      tier,
      'Redis database',
      String(TIER_REDIS_INDEX[tier]),
      index.length === 0 ? '0' : index,
    );
  }
}

async function queryCurrentDatabase(databaseUrl: string): Promise<string> {
  const client = new Client({
    connectionString: databaseUrl,
    application_name: 'aihub-be:runtime-tier-check',
    connectionTimeoutMillis: VERIFY_TIMEOUT_MS,
    statement_timeout: VERIFY_TIMEOUT_MS,
  });
  await client.connect();
  try {
    const result = await client.query<{ name: string }>(
      'SELECT current_database() AS name',
    );
    const name = result.rows[0]?.name;
    if (name === undefined) throw unverifiable('the database did not answer');
    return name;
  } finally {
    await client.end();
  }
}

function declaredTier(value: string | undefined): RuntimeTier {
  const tier = value?.trim();
  if (tier === 'production' || tier === 'sandbox') return tier;
  throw unverifiable('AIHUB_RUNTIME_DATABASE_SCOPE is missing or invalid');
}

function assertSame(
  tier: RuntimeTier,
  what: string,
  expected: string,
  reached: string,
): void {
  if (expected === reached) return;
  throw new RuntimeConnectionConfigurationError(
    `Runtime tier mismatch: declared ${tier} expects ${what} ${expected}, reached ${reached}`,
  );
}

function parseUrl(value: string, label: string): URL {
  try {
    return new URL(value);
  } catch {
    throw unverifiable(`the ${label} URL is invalid`);
  }
}

function unverifiable(reason: string): RuntimeConnectionConfigurationError {
  return new RuntimeConnectionConfigurationError(
    `Runtime tier cannot be verified: ${reason}`,
  );
}
