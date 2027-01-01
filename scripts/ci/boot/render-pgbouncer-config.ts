/** The unit suite's pure assertions for the production PgBouncer template. */

/** The CI topology, in place of the Vault-secret values production renders. */
export const CI_PGBOUNCER = {
  alias: 'aihub_db_lane',
  databaseHost: 'localhost',
  databasePort: 5432,
  databaseName: 'aihub_db_lane',
  maxDbConnections: 2,
  maxDbClientConnections: 64,
  maxClientConn: 64,
  // The published port the lane's client URL uses; production listens on 5432
  // inside its own container network.
  listenPort: 6432,
} as const;

export interface ConnectQueryTimeouts {
  readonly statement: number;
  readonly lock: number;
  readonly idleTransaction: number;
}

const TIMEOUT_SETTINGS = [
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
] as const;

/**
 * The three timeouts the template's `connect_query` sets, in milliseconds, so
 * the database-lane probe compares against the template and not a copy.
 */
export function connectQueryTimeouts(template: string): ConnectQueryTimeouts {
  const query = /connect_query='([^']*)'/.exec(template)?.[1];
  if (query === undefined) {
    throw new Error('the template carries no quoted connect_query literal');
  }
  const found = new Map<string, number>();
  for (const match of query.matchAll(
    /set_config\(\$\$([a-z_]+)\$\$,\$\$([^$]+)\$\$,false\)/g,
  )) {
    const [, name, raw] = match;
    if (name === undefined || raw === undefined) continue;
    if (!/^\d+$/.test(raw)) {
      throw new Error(
        `connect_query ${name} must be an integer number of milliseconds`,
      );
    }
    found.set(name, Number(raw));
  }
  if (
    found.size !== TIMEOUT_SETTINGS.length ||
    TIMEOUT_SETTINGS.some((name) => !found.has(name))
  ) {
    throw new Error(
      `connect_query must set only ${TIMEOUT_SETTINGS.join(', ')}`,
    );
  }
  const valueOf = (name: (typeof TIMEOUT_SETTINGS)[number]): number =>
    found.get(name) as number;
  return {
    statement: valueOf('statement_timeout'),
    lock: valueOf('lock_timeout'),
    idleTransaction: valueOf('idle_in_transaction_session_timeout'),
  };
}

/**
 * Renders the production template for the CI topology and refuses anything it
 * cannot resolve.
 */
export function renderCiPgBouncerConfig(
  template: string,
  settings: typeof CI_PGBOUNCER = CI_PGBOUNCER,
): string {
  connectQueryTimeouts(template);

  const values: ReadonlyMap<string, string> = new Map([
    ['$alias', settings.alias],
    ['$database.host', settings.databaseHost],
    ['$database.port', String(settings.databasePort)],
    ['$database.database', settings.databaseName],
    ['$database.max_db_connections', String(settings.maxDbConnections)],
    [
      '$database.max_db_client_connections',
      String(settings.maxDbClientConnections),
    ],
    ['.Data.data.max_client_conn', String(settings.maxClientConn)],
  ]);

  const rendered = template
    .split(/\r?\n/)
    // Whole-line directives are control flow, not config.
    .filter((line) => !/^\{\{[^{}]*\}\}$/.test(line.trim()))
    .map((line) =>
      line.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, expression: string) => {
        const value = values.get(expression);
        if (value === undefined) {
          throw new Error(`unsupported template expression: ${match}`);
        }
        return value;
      }),
    )
    .join('\n')
    .replace(/^listen_port = .*$/m, `listen_port = ${settings.listenPort}`);

  for (const required of [
    '[databases]',
    '[pgbouncer]',
    'pool_mode = transaction',
    `${settings.alias} = `,
    "connect_query='",
  ]) {
    if (!rendered.includes(required)) {
      throw new Error(`the rendered config is missing ${required}`);
    }
  }
  return `${rendered.trimEnd()}\n`;
}
