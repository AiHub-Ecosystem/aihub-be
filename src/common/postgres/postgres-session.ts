import type { PoolClient, PoolConfig } from 'pg';
import ConnectionParameters from 'pg/lib/connection-parameters';

export function utcPostgresConfig(config: PoolConfig): PoolConfig {
  const options = `${new ConnectionParameters(config).options ?? ''} -c TimeZone=UTC`;
  if (config.connectionString === undefined || config.connectionString === '') {
    return { ...config, options };
  }
  const url = new URL(config.connectionString);
  url.searchParams.set('options', options);
  return { ...config, connectionString: url.toString() };
}

export async function verifyPostgresUtc(
  client: PoolClient,
): Promise<'mismatch' | 'query_failure' | undefined> {
  try {
    const result = await client.query<{ utc: boolean }>(
      "SELECT current_setting('TimeZone') = 'UTC' AS utc",
    );
    return result.rows[0]?.utc === true ? undefined : 'mismatch';
  } catch {
    return 'query_failure';
  }
}

export function postgresSessionUnavailable(): Error {
  const error =
    // app-error-check: allow SQLSTATE connection failure must survive the stock Prisma adapter
    new Error('PostgreSQL UTC session verification failed');
  return Object.assign(error, { code: '08006' });
}
