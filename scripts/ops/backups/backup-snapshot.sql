-- Manifest evidence read from the backup's exported snapshot (#2451,
-- ADR-0276). The backup script feeds this to the psql session that holds the
-- repeatable-read transaction open while pg_dump imports the same snapshot.
--
-- Every marker is a query row, never \echo: psql flushes a query's results, so
-- the host can wait for each marker without relying on stdio buffering.
-- Output order: the exported snapshot id, one JSON row per application table,
-- __COUNTS_DONE__, the newest migration state as JSON, __READY__.
--
-- Empty tables are represented because every non-partition table is listed,
-- and a partitioned table is counted once through its parent while its
-- partitions (relispartition) are skipped.
SELECT pg_export_snapshot();
SELECT json_build_object(
  'schema', n.nspname,
  'table', c.relname,
  'rows', (xpath('/row/c/text()', query_to_xml(
    format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname),
    false, true, '')))[1]::text::bigint
)::text
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p')
  AND n.nspname !~ '^pg_'
  AND n.nspname <> 'information_schema'
  AND NOT c.relispartition
ORDER BY n.nspname, c.relname;
SELECT '__COUNTS_DONE__';
SELECT to_regclass('public.alembic_version') IS NOT NULL AS use_alembic \gset
\if :use_alembic
SELECT json_build_object(
  'filename', version_num,
  'applied_at', NULL,
  'source', 'alembic_version',
  'observed_at', to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
)::text
FROM alembic_version
ORDER BY version_num DESC
LIMIT 1;
\else
SELECT json_build_object(
  'filename', filename,
  'applied_at', to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
)::text
FROM schema_migrations
ORDER BY applied_at DESC, filename DESC
LIMIT 1;
\endif
SELECT '__READY__';
