import type { Pool, PoolClient } from 'pg';

interface ReferenceColumn {
  table_name: string;
  column_name: string;
  table_sql: string;
  column_sql: string;
}

interface AccountReference extends ReferenceColumn {
  rows: Record<string, unknown>[];
}

async function discover(
  connection: Pool | PoolClient,
): Promise<ReferenceColumn[]> {
  const result = await connection.query<ReferenceColumn>(`
    SELECT t.relname AS table_name, a.attname AS column_name,
           format('%I.%I', n.nspname, t.relname) AS table_sql,
           format('%I', a.attname) AS column_sql
    FROM pg_attribute a
    JOIN pg_class t ON t.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE (n.nspname = 'public' OR n.oid = pg_my_temp_schema())
      AND t.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
      AND (
        EXISTS (SELECT 1 FROM pg_constraint fk
                WHERE fk.contype = 'f' AND fk.conrelid = t.oid
                  AND fk.confrelid = 'public.user_accounts'::regclass
                  AND a.attnum = ANY(fk.conkey))
        OR (t.relname = 'user_accounts' AND a.attname = 'id')
        OR a.attname ~ '(^|_)(user_account_id|account_id|user_id|email|username)$'
        OR a.attname IN ('actor_scope', 'inviter_id', 'target_id', 'target_label')
      )
    ORDER BY n.nspname, t.relname, a.attname
  `);
  return result.rows;
}

/** Live FK discovery plus the account, address and audit-label names in the inventory. */
export async function userAccountReferences(
  connection: Pool | PoolClient,
  account: {
    readonly id: string;
    readonly email: string;
    readonly username: string;
  },
): Promise<AccountReference[]> {
  const found: AccountReference[] = [];
  for (const column of await discover(connection)) {
    // Identifiers are quoted by PostgreSQL's format(%I); personal values stay bound.
    const result = await connection.query<{ row: Record<string, unknown> }>(
      `SELECT to_jsonb(t) AS row FROM ${column.table_sql} t
       WHERE ${column.column_sql}::text = ANY($1::text[])
          OR strpos(${column.column_sql}::text, $2) > 0
       ORDER BY to_jsonb(t)::text`,
      [[account.id, account.email, account.username], account.id],
    );
    if (result.rows.length > 0)
      found.push({ ...column, rows: result.rows.map(({ row }) => row) });
  }
  return found;
}
