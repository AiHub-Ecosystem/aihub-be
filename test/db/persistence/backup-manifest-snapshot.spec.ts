import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Client } from 'pg';

import { isRecord } from '@/common/is-record';

import { createTestPool } from '../shared/database';

/**
 * The Backup manifest evidence (scripts/ops/backups/backup-snapshot.sql) must
 * describe the exported snapshot, not a later database state (#2451,
 * ADR-0276). Concurrent writes and post-snapshot pruning happen between the
 * evidence read and a second session importing the same snapshot, and both
 * sessions must agree with each other and with what the dump would hold.
 */
describe('Backup manifest evidence comes from the exported snapshot', () => {
  const pool = createTestPool();
  const snapshotSql = join(
    __dirname,
    '../../../scripts/ops/backups/backup-snapshot.sql',
  );
  const probeMigrations = [
    '99999_manifest_probe.sql',
    '999999_manifest_probe_newer.sql',
  ];

  type Row = { rows: number; table: string };

  function isTableRow(value: Record<string, unknown>): value is Row {
    return (
      typeof value['schema'] === 'string' &&
      typeof value['table'] === 'string' &&
      typeof value['rows'] === 'number'
    );
  }

  function isMigration(value: Record<string, unknown>): value is {
    filename: string;
    applied_at: string;
  } {
    return (
      typeof value['filename'] === 'string' &&
      typeof value['applied_at'] === 'string'
    );
  }

  /** Reads the SQL file the way the backup does and returns its evidence rows. */
  async function readEvidence(client: Client): Promise<{
    snapshotId: string;
    tables: Row[];
    migration: { filename: string; applied_at: string };
  }> {
    const source = await readFile(snapshotSql, 'utf8');
    const { rows: migrationSourceRows } = await client.query<{
      use_alembic: boolean;
    }>(
      "SELECT to_regclass('public.alembic_version') IS NOT NULL AS use_alembic",
    );
    const migrationBranches =
      /SELECT to_regclass\('public\.alembic_version'\) IS NOT NULL AS use_alembic \\gset\s+\\if :use_alembic\s+([\s\S]*?)\\else\s+([\s\S]*?)\\endif/;
    const sql = source.replace(
      migrationBranches,
      migrationSourceRows[0]?.use_alembic === true ? '$1' : '$2',
    );
    if (sql === source) throw new Error('no migration evidence branch');
    const result = await client.query(sql);
    // A multi-statement simple query yields one result per statement. With
    // -A -t style text output each row is a one-element array.
    const rows: unknown[] = [];
    const results: unknown[] = Array.isArray(result) ? result : [result];
    for (const entry of results) {
      if (!isRecord(entry) || !Array.isArray(entry['rows'])) continue;
      for (const row of entry['rows']) {
        if (Array.isArray(row)) rows.push(row[0]);
        else if (isRecord(row)) rows.push(Object.values(row)[0]);
      }
    }
    const snapshotId = String(rows[0]);
    const tables: Row[] = [];
    let migration: { filename: string; applied_at: string } | undefined;
    for (const row of rows) {
      if (typeof row !== 'string') continue;
      if (row === '__COUNTS_DONE__') continue;
      if (row === '__READY__') continue;
      if (!row.startsWith('{')) continue; // the exported snapshot id
      const parsed: unknown = JSON.parse(row);
      if (!isRecord(parsed)) continue;
      if (isTableRow(parsed)) tables.push(parsed);
      else if (isMigration(parsed)) migration = parsed;
    }
    if (migration === undefined) throw new Error('no migration evidence row');
    return { snapshotId, tables, migration };
  }

  beforeAll(async () => {
    const client = await pool.connect();
    try {
      await client.query(`
        CREATE TABLE manifest_probe_users (id integer PRIMARY KEY);
        CREATE TABLE manifest_probe_empty (id integer PRIMARY KEY);
        CREATE TABLE manifest_probe_events (id integer, at date)
          PARTITION BY RANGE (at);
        CREATE TABLE manifest_probe_events_p1
          PARTITION OF manifest_probe_events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
        CREATE TABLE manifest_probe_events_p2
          PARTITION OF manifest_probe_events FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
        INSERT INTO manifest_probe_users VALUES (1), (2), (3);
        INSERT INTO manifest_probe_events VALUES (1, '2026-06-01'), (2, '2026-06-02'), (3, '2027-06-01');
        CREATE TABLE IF NOT EXISTS schema_migrations (
          filename text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO schema_migrations (filename, applied_at) VALUES
          ('99999_manifest_probe.sql', '2099-06-01T00:00:00Z')
          ON CONFLICT (filename) DO UPDATE SET applied_at = EXCLUDED.applied_at;
      `);
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    const client = await pool.connect();
    try {
      await client.query(
        'DELETE FROM schema_migrations WHERE filename = ANY ($1::text[])',
        [probeMigrations],
      );
      await client.query(
        'DROP TABLE IF EXISTS manifest_probe_events, manifest_probe_users, manifest_probe_empty',
      );
    } finally {
      client.release();
      await pool.end();
    }
  });

  it('keeps dump and manifest aligned while the live database changes', async () => {
    const writer = await pool.connect();
    const snapshotter = await pool.connect();
    const importer = await pool.connect();
    try {
      await snapshotter.query(
        'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
      );
      const evidence = await readEvidence(snapshotter);
      expect(evidence.snapshotId).toMatch(/^[0-9A-F]+-[0-9A-F]+-[0-9]+$/);

      const byTable = new Map(
        evidence.tables.map((row) => [row.table, row.rows]),
      );
      expect(byTable.get('manifest_probe_users')).toBe(3);
      // An intentionally empty table is represented, not omitted.
      expect(byTable.get('manifest_probe_empty')).toBe(0);
      // A partitioned table is counted once under its logical name, and its
      // partitions are not separate entries.
      expect(byTable.get('manifest_probe_events')).toBe(3);
      expect([...byTable.keys()].some((name) => name.includes('_p1'))).toBe(
        false,
      );
      expect(evidence.migration.filename).toBe('99999_manifest_probe.sql');

      // Concurrent writes and pruning after the snapshot was taken.
      await writer.query(`
        INSERT INTO manifest_probe_users VALUES (4), (5), (6), (7), (8);
        DELETE FROM manifest_probe_users WHERE id = 1;
        INSERT INTO manifest_probe_events VALUES (4, '2026-06-03');
        INSERT INTO schema_migrations (filename, applied_at) VALUES ('999999_manifest_probe_newer.sql', '2099-06-02T00:00:00Z');
      `);

      // A second session imports the same snapshot: it sees exactly the
      // manifest's counts, not the later state.
      await importer.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await importer.query(`SET TRANSACTION SNAPSHOT '${evidence.snapshotId}'`);
      const imported = await importer.query<{
        users: string;
        events: string;
        migration: string;
      }>(`
        SELECT
          (SELECT count(*) FROM manifest_probe_users) AS users,
          (SELECT count(*) FROM manifest_probe_events) AS events,
          (SELECT filename FROM schema_migrations ORDER BY applied_at DESC, filename DESC LIMIT 1) AS migration
      `);
      expect(imported.rows[0]).toEqual({
        users: '3',
        events: '3',
        migration: '99999_manifest_probe.sql',
      });

      // The live database has moved on, which is what makes the alignment
      // above meaningful rather than trivially true.
      const live = await writer.query<{ users: string; events: string }>(`
        SELECT
          (SELECT count(*) FROM manifest_probe_users) AS users,
          (SELECT count(*) FROM manifest_probe_events) AS events
      `);
      expect(live.rows[0]).toEqual({ users: '7', events: '4' });
    } finally {
      await importer.query('ROLLBACK').catch(() => undefined);
      await snapshotter.query('ROLLBACK').catch(() => undefined);
      importer.release();
      snapshotter.release();
      writer.release();
    }
  });
});
