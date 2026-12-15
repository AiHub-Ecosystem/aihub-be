import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { PostgresOrganizationAuditRecorder } from '@/modules/identity/shared/infrastructure/postgres-organization-audit-recorder';
import { PostgresWritingEmbedConfigRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-config.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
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

describe('writing embed configurations (real Postgres)', () => {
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
    const audits = await pool.query(
      `SELECT action FROM organization_audit_events
       WHERE organization_id = $1 ORDER BY occurred_at, id`,
      [ORGANIZATION_ID],
    );
    expect(
      (audits.rows as unknown as { action: string }[]).map((row) => row.action),
    ).toEqual([
      'organization.writing_embed_origin_added',
      'organization.writing_embed_origin_removed',
    ]);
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
