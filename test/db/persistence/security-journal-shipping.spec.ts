import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { ulid } from 'ulid';
import { createTestPool } from '../shared/database';

const idsSql = readFileSync(
  'scripts/ops/backups/security-journal-select.sql',
  'utf8',
);
const payloadSql = readFileSync(
  'scripts/ops/backups/security-journal-payload.sql',
  'utf8',
);
const markSql = readFileSync(
  'scripts/ops/backups/security-journal-mark.sql',
  'utf8',
);
const pruneSql = readFileSync(
  'scripts/ops/backups/security-journal-prune.sql',
  'utf8',
);
let pool: Pool;
function newId(): string {
  return `sj_${ulid()}`;
}
function selectSql(batchSize = 500): string {
  return idsSql.replace(/:'batch_size'/, `'${batchSize}'`);
}
function markUploaded(ids: string[]): string {
  const csv = ids.join(',');
  return markSql.replace(/:'ids'/g, `'${csv}'`);
}

beforeAll(() => {
  pool = createTestPool();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await pool.query('DELETE FROM security_journal');
});

async function insert(
  id: string,
  recordedAt: Date,
  shippedAt: Date | null = null,
) {
  await pool.query(
    `INSERT INTO security_journal (id, act, organization_id, recorded_at, state, shipped_at)
     VALUES ($1, 'organization.suspended', 'org_security_journal_shipping', $2, '{}'::jsonb, $3)`,
    [id, recordedAt, shippedAt],
  );
}

describe('security journal ship SQL', () => {
  it('finds a late committing older row after a later row was already shipped', async () => {
    const first = newId();
    const later = newId();
    const olderLate = newId();
    await insert(first, new Date('2026-12-24T00:00:01Z'));
    await insert(later, new Date('2026-12-24T00:00:03Z'));
    await pool.query(markUploaded([first, later]));
    await insert(olderLate, new Date('2026-12-24T00:00:02Z'));
    const found = await pool.query<{ id: string }>(selectSql(), []);
    expect(found.rows.map(({ id }) => id)).toEqual([olderLate]);
  });

  it('marks only ids from the uploaded object when a row arrives after selection', async () => {
    const uploaded = newId();
    const concurrent = newId();
    await insert(uploaded, new Date('2026-12-24T00:00:01Z'));
    const selected = await pool.query<{ id: string }>(selectSql(), []);
    expect(selected.rows.map(({ id }) => id)).toEqual([uploaded]);
    await insert(concurrent, new Date('2026-12-24T00:00:02Z'));
    await pool.query(markUploaded(selected.rows.map(({ id }) => id)));
    const states = await pool.query<{ id: string; shipped_at: Date | null }>(
      'SELECT id, shipped_at FROM security_journal WHERE id = ANY($1::text[]) ORDER BY id',
      [[uploaded, concurrent]],
    );
    expect(
      states.rows.find(({ id }) => id === uploaded)?.shipped_at,
    ).not.toBeNull();
    expect(
      states.rows.find(({ id }) => id === concurrent)?.shipped_at,
    ).toBeNull();
  });

  it('ships a restored row again when shipped_at is reset to null', async () => {
    const id = newId();
    await insert(id, new Date('2026-12-24T00:00:01Z'));
    await pool.query(markUploaded([id]));
    await pool.query(
      'UPDATE security_journal SET shipped_at = NULL WHERE id = $1',
      [id],
    );
    const rows = await pool.query<{ id: string }>(selectSql(), []);
    expect(rows.rows.map(({ id: selectedId }) => selectedId)).toEqual([id]);
    await pool.query(
      markUploaded(rows.rows.map(({ id: selectedId }) => selectedId)),
    );
    const shippedAgain = await pool.query<{ shipped_at: Date | null }>(
      'SELECT shipped_at FROM security_journal WHERE id = $1',
      [id],
    );
    expect(shippedAgain.rows[0]?.shipped_at).not.toBeNull();
  });

  it('prunes only shipped rows older than 30 days', async () => {
    const oldShipped = newId();
    const recentShipped = newId();
    const oldUnshipped = newId();
    const now = Date.now();
    await insert(
      oldShipped,
      new Date(now - 31 * 24 * 60 * 60 * 1000),
      new Date(now - 31 * 24 * 60 * 60 * 1000),
    );
    await insert(
      recentShipped,
      new Date(now - 24 * 60 * 60 * 1000),
      new Date(now - 24 * 60 * 60 * 1000),
    );
    await insert(oldUnshipped, new Date(now - 31 * 24 * 60 * 60 * 1000));
    await pool.query(pruneSql);
    const rows = await pool.query<{ id: string }>(
      'SELECT id FROM security_journal WHERE id = ANY($1::text[]) ORDER BY id',
      [[oldShipped, recentShipped, oldUnshipped]],
    );
    expect(rows.rows.map(({ id }) => id)).toEqual(
      [recentShipped, oldUnshipped].sort(),
    );
  });

  it('writes one JSON object per row with UTC microseconds and only the payload fields', async () => {
    const id = newId();
    await insert(id, new Date('2026-12-24T00:00:01.123Z'));
    const csv = id;
    const sql = payloadSql.replace(/:'ids'/g, `'${csv}'`);
    const payload = await pool.query<{ json_build_object: string }>(sql);
    const line = payload.rows[0]?.json_build_object ?? '';
    const current = await pool.query<{ name: string }>(
      'SELECT current_database() AS name',
    );
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      database: current.rows[0]?.name,
      id,
      act: 'organization.suspended',
      organization_id: 'org_security_journal_shipping',
      user_account_id: null,
      recorded_at: '2026-12-24T00:00:01.123000Z',
      state: {},
    });
  });
});
