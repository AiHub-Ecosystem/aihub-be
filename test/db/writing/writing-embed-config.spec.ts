import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { replaySecurityJournalAct } from '@/cli/commands/restore/security-journal-reapply-acts';
import type { SecurityJournalPayloadRecord } from '@/cli/commands/restore/security-journal-reapply-types';
import { PostgresOrganizationManagerWriteAuthority } from '@/modules/identity/membership/infrastructure/postgres-organization-manager-write-authority';
import { PostgresOrganizationAuditRecorder } from '@/modules/identity/shared/infrastructure/postgres-organization-audit-recorder';
import { PostgresWritingEmbedConfigRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-config.repository';
import {
  createTestPool,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

// Embed origin configurations (#2412) live in the control plane, one row per
// Organization and Environment. Writes are audited in the same transaction;
// reads never mutate.

const ORGANIZATION_ID = 'org_embed_config';
const ACTOR_USERNAME = 'embed-operator';
const NOW = new Date('2026-12-15T06:00:00.000Z');
const ACTOR_ID = `usr_${ulid(NOW.getTime())}`;
const ORIGIN = 'https://school.example.com';

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let repository: PostgresWritingEmbedConfigRepository;

beforeAll(() => {
  client = createFixturePrismaClient(testDatabaseUrl());
  pool = createTestPool();
  repository = new PostgresWritingEmbedConfigRepository(
    client,
    client,
    new PostgresOrganizationAuditRecorder(),
    new PostgresOrganizationManagerWriteAuthority(),
  );
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  // Audit events are append-only, so cleanup truncates instead of deleting.
  await pool.query(
    `TRUNCATE writing_embed_configs, organization_audit_events,
       organizations, user_accounts RESTART IDENTITY CASCADE`,
  );
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [ACTOR_ID, ACTOR_USERNAME, NOW],
  );
  await pool.query(
    `INSERT INTO organizations
       (id, name, status, entitlements, rate_limit_rpm, max_concurrent,
        monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, 'Embed Org', 'active', ARRAY['writing'], 60, 5, 100, false, $2, $2)`,
    [ORGANIZATION_ID, NOW],
  );
});

function mutation(origin: string) {
  return {
    actorUsername: ACTOR_USERNAME,
    organizationId: ORGANIZATION_ID,
    environment: 'production' as const,
    origin,
    requestId: 'req-embed-1',
    occurredAt: NOW,
  };
}

function removalRecord(embedId: string): SecurityJournalPayloadRecord {
  return {
    database: 'aihub',
    id: `sj_${ulid()}`,
    recordedAt: '2026-12-20T09:00:00.123456Z',
    entry: {
      act: 'writing_embed_origin.removed',
      organizationId: ORGANIZATION_ID,
      state: { embedId, environment: 'production', origin: ORIGIN },
    },
  };
}

async function replayRemovedOrigin(
  record: SecurityJournalPayloadRecord,
  actorUserAccountId = ACTOR_ID,
  apply = true,
) {
  return await replaySecurityJournalAct(
    client,
    { record, outcome: 'apply', reason: 'test' },
    actorUserAccountId,
    apply,
  );
}

async function addManagerMembership(
  role: 'owner' | 'admin' | 'member',
  status: 'active' | 'disabled' = 'active',
) {
  await pool.query(
    `INSERT INTO organization_members
       (organization_id, user_account_id, role, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5)`,
    [ORGANIZATION_ID, ACTOR_ID, role, status, NOW],
  );
}

describe('writing embed configurations (real Postgres)', () => {
  it('preview reports would_apply without changing the configuration, audit or journal', async () => {
    const added = await repository.addOrigin(mutation(ORIGIN));
    if (added.kind !== 'added') throw new Error('expected added');
    const record = removalRecord(added.config.embedId);
    const beforeConfig = await repository.findConfig(
      ORGANIZATION_ID,
      'production',
    );
    const beforeAudits = await pool.query(
      'SELECT action, detail FROM organization_audit_events WHERE organization_id = $1 ORDER BY id',
      [ORGANIZATION_ID],
    );
    const beforeJournal = await pool.query(
      `SELECT id, act, organization_id, user_account_id, recorded_at, state, shipped_at
       FROM security_journal WHERE organization_id = $1 ORDER BY id`,
      [ORGANIZATION_ID],
    );

    await expect(replayRemovedOrigin(record, ACTOR_ID, false)).resolves.toEqual(
      {
        outcome: 'would_apply',
      },
    );
    expect(await repository.findConfig(ORGANIZATION_ID, 'production')).toEqual(
      beforeConfig,
    );
    expect(
      await pool.query(
        'SELECT action, detail FROM organization_audit_events WHERE organization_id = $1 ORDER BY id',
        [ORGANIZATION_ID],
      ),
    ).toEqual(beforeAudits);
    expect(
      await pool.query(
        `SELECT id, act, organization_id, user_account_id, recorded_at, state, shipped_at
         FROM security_journal WHERE organization_id = $1 ORDER BY id`,
        [ORGANIZATION_ID],
      ),
    ).toEqual(beforeJournal);
  });

  it('replays origin removal with one stamped audit event and marker, then holds the second run', async () => {
    const added = await repository.addOrigin(mutation(ORIGIN));
    if (added.kind !== 'added') throw new Error('expected added');
    const entryId = `sj_${ulid()}`;
    const recordedAt = '2026-12-20T09:00:00.123456Z';
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: entryId,
      recordedAt,
      entry: {
        act: 'writing_embed_origin.removed',
        organizationId: ORGANIZATION_ID,
        state: {
          embedId: added.config.embedId,
          environment: 'production',
          origin: ORIGIN,
        },
      },
    };

    await expect(replayRemovedOrigin(record)).resolves.toEqual({
      outcome: 'applied',
    });
    await expect(
      repository.findConfig(ORGANIZATION_ID, 'production'),
    ).resolves.toMatchObject({
      embedId: added.config.embedId,
      origins: [],
    });
    const audits = await pool.query<{
      action: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT action, detail FROM organization_audit_events
       WHERE organization_id = $1 AND action = 'organization.writing_embed_origin_removed'`,
      [ORGANIZATION_ID],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.detail).toMatchObject({
      securityJournalEntryId: entryId,
      securityJournalRecordedAt: recordedAt,
    });
    expect(
      (
        await pool.query('SELECT id FROM security_journal WHERE id = $1', [
          entryId,
        ])
      ).rowCount,
    ).toBe(1);

    await expect(replayRemovedOrigin(record)).resolves.toEqual({
      outcome: 'held',
    });
    expect(
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM organization_audit_events
       WHERE organization_id = $1 AND action = 'organization.writing_embed_origin_removed'`,
          [ORGANIZATION_ID],
        )
      ).rows[0]?.n,
    ).toBe(1);
  });

  it('reports a missing configuration as absent and records its marker', async () => {
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: `sj_${ulid()}`,
      recordedAt: '2026-12-20T09:00:00.123456Z',
      entry: {
        act: 'writing_embed_origin.removed',
        organizationId: ORGANIZATION_ID,
        state: {
          embedId: 'emb_01J00000000000000000000000',
          environment: 'production',
          origin: ORIGIN,
        },
      },
    };
    await expect(replayRemovedOrigin(record)).resolves.toEqual({
      outcome: 'absent',
    });
    expect(
      (
        await pool.query('SELECT id FROM security_journal WHERE id = $1', [
          record.id,
        ])
      ).rowCount,
    ).toBe(1);
  });

  it('settles an already absent origin without a second audit event', async () => {
    const added = await repository.addOrigin(mutation(ORIGIN));
    if (added.kind !== 'added') throw new Error('expected added');
    await repository.removeOrigin(mutation(ORIGIN));
    const record = removalRecord(added.config.embedId);

    await expect(replayRemovedOrigin(record)).resolves.toEqual({
      outcome: 'already_satisfied',
    });
    expect(
      (
        await pool.query('SELECT id FROM security_journal WHERE id = $1', [
          record.id,
        ])
      ).rowCount,
    ).toBe(1);
    const audits = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM organization_audit_events
       WHERE organization_id = $1 AND action = 'organization.writing_embed_origin_removed'`,
      [ORGANIZATION_ID],
    );
    expect(audits.rows[0]?.n).toBe(1);
  });

  it('reports a different embed id as subject_mismatch without keeping a marker', async () => {
    const added = await repository.addOrigin(mutation(ORIGIN));
    if (added.kind !== 'added') throw new Error('expected added');
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: `sj_${ulid()}`,
      recordedAt: '2026-12-20T09:00:00.123456Z',
      entry: {
        act: 'writing_embed_origin.removed',
        organizationId: ORGANIZATION_ID,
        state: {
          embedId: 'emb_01J00000000000000000000001',
          environment: 'production',
          origin: ORIGIN,
        },
      },
    };
    await expect(replayRemovedOrigin(record)).resolves.toEqual({
      outcome: 'unresolved',
      reason: 'subject_mismatch',
      organizationId: ORGANIZATION_ID,
    });
    expect(
      (
        await pool.query('SELECT id FROM security_journal WHERE id = $1', [
          record.id,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      repository.findConfig(ORGANIZATION_ID, 'production'),
    ).resolves.toMatchObject({
      embedId: added.config.embedId,
      origins: [ORIGIN],
    });
  });

  it('rolls back the marker and origin removal when the audit insert fails', async () => {
    const added = await repository.addOrigin(mutation(ORIGIN));
    if (added.kind !== 'added') throw new Error('expected added');
    const record: SecurityJournalPayloadRecord = {
      database: 'aihub',
      id: `sj_${ulid()}`,
      recordedAt: '2026-12-20T09:00:00.123456Z',
      entry: {
        act: 'writing_embed_origin.removed',
        organizationId: ORGANIZATION_ID,
        state: {
          embedId: added.config.embedId,
          environment: 'production',
          origin: ORIGIN,
        },
      },
    };
    await expect(
      replayRemovedOrigin(record, `usr_${ulid()}`),
    ).rejects.toBeDefined();
    expect(
      (
        await pool.query('SELECT id FROM security_journal WHERE id = $1', [
          record.id,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(
      repository.findConfig(ORGANIZATION_ID, 'production'),
    ).resolves.toMatchObject({
      embedId: added.config.embedId,
      origins: [ORIGIN],
    });
  });

  it('adds an origin, mints the embed_id, and audits the change', async () => {
    const added = await repository.addOrigin(mutation(ORIGIN));

    expect(added.kind).toBe('added');
    if (added.kind !== 'added') throw new Error('expected added');
    expect(added.config.embedId).toMatch(/^emb_[0-9A-HJKMNP-TV-Z]{26}$/);
    await expect(
      repository.findConfig(ORGANIZATION_ID, 'production'),
    ).resolves.toEqual(added.config);
    await expect(
      repository.findByEmbedId(added.config.embedId),
    ).resolves.toEqual(added.config);

    const audits = await pool.query(
      `SELECT action, detail FROM organization_audit_events
       WHERE organization_id = $1 ORDER BY occurred_at`,
      [ORGANIZATION_ID],
    );
    expect(audits.rows).toEqual([
      {
        action: 'organization.writing_embed_origin_added',
        detail: {
          embedId: added.config.embedId,
          environment: 'production',
          origin: ORIGIN,
        },
      },
    ]);
  });

  it('records the signed-in manager as the audit actor', async () => {
    // The journal is append-only and survives the cleanup between tests, so
    // this test reads back its own origin only.
    const origin = 'https://manager.example.com';
    await addManagerMembership('owner');

    const result = await repository.addOrigin({
      ...mutation(origin),
      actorUserId: ACTOR_ID,
    });

    expect(result.kind).toBe('added');
    const audit = await pool.query<{
      actor_user_account_id: string;
      actor_source: string;
    }>(
      `SELECT actor_user_account_id, actor_source FROM organization_audit_events
       WHERE organization_id = $1 AND action = 'organization.writing_embed_origin_added'`,
      [ORGANIZATION_ID],
    );
    expect(audit.rows).toEqual([
      {
        actor_user_account_id: ACTOR_ID,
        actor_source: 'authenticated_user',
      },
    ]);
    const journal = await pool.query<{
      act: string;
      state: Record<string, unknown>;
    }>(
      `SELECT act, state FROM security_journal
       WHERE organization_id = $1 AND act = 'writing_embed_origin.added'
         AND state->>'origin' = $2`,
      [ORGANIZATION_ID, origin],
    );
    expect(journal.rows).toHaveLength(1);
    expect(journal.rows[0]?.state).toMatchObject({
      environment: 'production',
      origin,
    });
  });

  it.each([
    ['owner', 'active', 'active', 'added'],
    ['admin', 'active', 'active', 'added'],
    ['member', 'active', 'active', 'caller_not_authorized'],
    ['owner', 'disabled', 'active', 'caller_not_authorized'],
    ['owner', 'active', 'suspended', 'caller_not_authorized'],
  ] as const)(
    'applies manager authority for role=%s membership=%s organization=%s',
    async (role, membershipStatus, organizationStatus, expected) => {
      await addManagerMembership(role, membershipStatus);
      if (organizationStatus === 'suspended') {
        await pool.query('UPDATE organizations SET status = $2 WHERE id = $1', [
          ORGANIZATION_ID,
          organizationStatus,
        ]);
      }
      const result = await repository.addOrigin({
        ...mutation(ORIGIN),
        actorUserId: ACTOR_ID,
      });
      expect(result.kind).toBe(expected);
    },
  );

  it('refuses an add that queues behind a committed manager demotion', async () => {
    // The journal is append-only and survives the cleanup between tests, so
    // this test reads back its own origin only.
    const origin = 'https://demoted.example.com';
    await addManagerMembership('admin');
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const holderPid = await holder
        .query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        .then(({ rows }) => rows[0]?.pid);
      await holder.query(
        'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
        [ORGANIZATION_ID],
      );
      await holder.query(
        `UPDATE organization_members SET role = 'member'
         WHERE organization_id = $1 AND user_account_id = $2`,
        [ORGANIZATION_ID, ACTOR_ID],
      );
      const pending = repository.addOrigin({
        ...mutation(origin),
        actorUserId: ACTOR_ID,
      });
      if (holderPid === undefined) throw new Error('missing PostgreSQL pid');
      await waitForBlockedBy(pool, holderPid);
      await holder.query('COMMIT');

      await expect(pending).resolves.toEqual({ kind: 'caller_not_authorized' });
      await expect(
        repository.findConfig(ORGANIZATION_ID, 'production'),
      ).resolves.toBeUndefined();
      const audits = await pool.query(
        `SELECT id FROM organization_audit_events
         WHERE organization_id = $1 AND action = 'organization.writing_embed_origin_added'`,
        [ORGANIZATION_ID],
      );
      expect(audits.rows).toHaveLength(0);
      const journal = await pool.query(
        `SELECT id FROM security_journal
         WHERE organization_id = $1 AND act = 'writing_embed_origin.added'
         AND state->>'origin' = $2`,
        [ORGANIZATION_ID, origin],
      );
      expect(journal.rows).toHaveLength(0);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('treats a repeated add as already present without a second audit row', async () => {
    await repository.addOrigin(mutation(ORIGIN));

    const again = await repository.addOrigin(mutation(ORIGIN));

    expect(again.kind).toBe('already_present');
    const audits = await pool.query(
      'SELECT count(*)::int AS n FROM organization_audit_events WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    expect(audits.rows).toEqual([{ n: 1 }]);
  });

  it('removes origins down to an empty allowlist that keeps its embed_id', async () => {
    const added = await repository.addOrigin(mutation(ORIGIN));
    if (added.kind !== 'added') throw new Error('expected added');

    const removed = await repository.removeOrigin(mutation(ORIGIN));

    expect(removed).toMatchObject({
      kind: 'removed',
      config: { embedId: added.config.embedId, origins: [] },
    });
    const again = await repository.removeOrigin(mutation(ORIGIN));
    expect(again.kind).toBe('not_present');
    const audits = await pool.query<{ action: string }>(
      `SELECT action FROM organization_audit_events
       WHERE organization_id = $1 ORDER BY occurred_at, id`,
      [ORGANIZATION_ID],
    );
    expect(
      audits.rows.map((row) => row.action).sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      [
        'organization.writing_embed_origin_added',
        'organization.writing_embed_origin_removed',
      ].sort((left, right) => left.localeCompare(right)),
    );
  });

  it('refuses the 21st origin', async () => {
    const origins = Array.from(
      { length: 20 },
      (_unused, index) => `https://school${index}.example.com`,
    );
    await pool.query(
      `INSERT INTO writing_embed_configs (embed_id, organization_id, environment, origins)
       VALUES ('emb_01J8QK3M7XW2P5NRTVA9BCDEFG', $1, 'production', $2)`,
      [ORGANIZATION_ID, origins],
    );

    await expect(
      repository.addOrigin(mutation('https://one-more.example.com')),
    ).resolves.toEqual({ kind: 'limit_exceeded' });
  });

  it('refuses an inactive actor and an unknown organization without writing', async () => {
    await expect(
      repository.addOrigin({ ...mutation(ORIGIN), actorUsername: 'nobody' }),
    ).resolves.toEqual({ kind: 'actor_invalid' });
    await expect(
      repository.addOrigin({
        ...mutation(ORIGIN),
        organizationId: 'org_missing',
      }),
    ).resolves.toEqual({ kind: 'organization_not_found' });
    await expect(
      repository.findConfig(ORGANIZATION_ID, 'production'),
    ).resolves.toBeUndefined();
  });
});
