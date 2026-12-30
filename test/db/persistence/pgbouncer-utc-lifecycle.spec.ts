import { Pool } from 'pg';

import { createPrismaClient } from '@/modules/persistence/infrastructure/prisma-client';
import { queryRawRows } from '@/modules/persistence/persistence.module';
const POOLER_URL = process.env['AIHUB_PGBOUNCER_TEST_URL']?.trim();
const describePooler = POOLER_URL === undefined ? describe.skip : describe;

describePooler('PgBouncer per-client UTC tracking', () => {
  it('observes backend reassignment and same-backend reuse after a separate New York client', async () => {
    const url = POOLER_URL ?? '';
    const managed = createPrismaClient('runtime', url, {
      max: 1,
      transactionPoolerEnabled: true,
    });
    const foreign = new Pool({
      connectionString: url,
      max: 2,
      connectionTimeoutMillis: 3_000,
    });
    const clients = [];
    try {
      const [initial] = await queryRawRows<{ pid: number }>(
        managed.prisma,
        'SELECT pg_backend_pid() AS pid',
        [],
        { pid: 'pg/int4@1' },
      );
      expect(initial?.pid).toBeGreaterThan(0);
      for (let index = 0; index < 2; index += 1) {
        const client = await foreign.connect();
        clients.push(client);
        await client.query('BEGIN');
        await client.query("SET TIME ZONE 'America/New_York'");
      }
      const backends = await Promise.all(
        clients.map(async (client) => {
          const result = await client.query<{ pid: number; timezone: string }>(
            "SELECT pg_backend_pid() AS pid, current_setting('TimeZone') AS timezone",
          );
          return result.rows[0];
        }),
      );
      expect(new Set(backends.map((row) => row?.pid)).size).toBe(2);
      expect(backends.map((row) => row?.timezone)).toEqual([
        'America/New_York',
        'America/New_York',
      ]);
      expect(backends.some((row) => row?.pid === initial?.pid)).toBe(true);
      const otherIndex = backends.findIndex((row) => row?.pid !== initial?.pid);
      const other = clients[otherIndex];
      if (other === undefined)
        throw new Error('the pooler did not assign a second backend');
      const otherPid = backends[otherIndex]?.pid;
      await other.query('COMMIT');
      const switched = await readManaged();
      expect(switched).toEqual({
        pid: otherPid,
        timezone: 'UTC',
        epoch: 1_794_744_900_000,
        elapsed: true,
      });
      expect(switched?.pid).not.toBe(initial?.pid);

      await other.query('BEGIN');
      await other.query("SET TIME ZONE 'America/New_York'");
      const contaminated = await other.query<{ pid: number; timezone: string }>(
        "SELECT pg_backend_pid() AS pid, current_setting('TimeZone') AS timezone",
      );
      expect(contaminated.rows[0]).toEqual({
        pid: otherPid,
        timezone: 'America/New_York',
      });
      await other.query('COMMIT');
      expect(await readManaged()).toEqual(switched);

      async function readManaged() {
        return managed.prisma.transaction(async (transaction) => {
          const instant = new Date('2026-11-15T12:15:00Z');
          const [row] = await queryRawRows<{
            pid: number;
            timezone: string;
            epoch: number;
            elapsed: boolean;
          }>(
            transaction,
            `SELECT pg_backend_pid() AS pid, current_setting('TimeZone') AS timezone,
                    (EXTRACT(EPOCH FROM $1::timestamptz) * 1000)::float8 AS epoch,
                    $1::timestamptz < '2026-11-15T13:00:00Z'::timestamptz AS elapsed`,
            [instant],
            {
              pid: 'pg/int4@1',
              timezone: 'pg/text@1',
              epoch: 'pg/float8@1',
              elapsed: 'pg/bool@1',
            },
          );
          return row;
        });
      }
    } finally {
      for (const client of clients) {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
      await managed.close();
      await foreign.end();
    }
  });
});
