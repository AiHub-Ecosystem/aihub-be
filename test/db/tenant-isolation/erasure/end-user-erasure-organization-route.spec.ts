import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { PostgresOrganizationManagerWriteAuthority } from '@/modules/identity/membership/infrastructure/postgres-organization-manager-write-authority';
import type { OrganizationAuditRecorderPort } from '@/modules/identity/public/organization-audit';
import { PostgresOrganizationAuditRecorder } from '@/modules/identity/shared/infrastructure/postgres-organization-audit-recorder';
import { PostgresOrganizationErasureAccess } from '@/modules/identity/shared/infrastructure/postgres-organization-erasure-access';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import {
  createTestPool,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

const ORG_A = 'org_erasure_route_a';
const ORG_B = 'org_erasure_route_b';
const NOW = new Date('2026-12-29T10:00:00.000Z');
const OWNER_ID = `usr_${ulid(NOW.getTime())}`;
const ADMIN_ID = `usr_${ulid(NOW.getTime() + 1)}`;
const MEMBER_ID = `usr_${ulid(NOW.getTime() + 2)}`;

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let repository: PostgresEndUserErasureRepository;

function repositoryWithAudit(auditRecorder: OrganizationAuditRecorderPort) {
  return new PostgresEndUserErasureRepository(
    client,
    new PostgresOrganizationErasureAccess(
      auditRecorder,
      new PostgresOrganizationManagerWriteAuthority(),
    ),
  );
}

beforeAll(() => {
  client = createFixturePrismaClient(testDatabaseUrl());
  pool = createTestPool();
  repository = repositoryWithAudit(new PostgresOrganizationAuditRecorder());
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE end_user_erasure_steps, end_user_erasure_workflows,
       organization_audit_events, organization_members,
       organizations, user_accounts RESTART IDENTITY CASCADE`,
  );
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, 'erasure-owner', 'active', $4, $4),
            ($2, 'erasure-admin', 'active', $4, $4),
            ($3, 'erasure-member', 'active', $4, $4)`,
    [OWNER_ID, ADMIN_ID, MEMBER_ID, NOW],
  );
  await pool.query(
    `INSERT INTO organizations (id, name, status, created_at, updated_at)
     VALUES ($1, 'Org A', 'active', $3, $3),
            ($2, 'Org B', 'active', $3, $3)`,
    [ORG_A, ORG_B, NOW],
  );
  await pool.query(
    `INSERT INTO organization_members
       (organization_id, user_account_id, role, status, created_at, updated_at)
     VALUES ($1, $3, 'owner', 'active', $5, $5),
            ($1, $4, 'admin', 'active', $5, $5),
            ($1, $6, 'member', 'active', $5, $5),
            ($2, $3, 'owner', 'active', $5, $5)`,
    [ORG_A, ORG_B, OWNER_ID, ADMIN_ID, NOW, MEMBER_ID],
  );
});

describe('customer end-user erasure route persistence (real Postgres)', () => {
  it('starts one workflow, records one audit event and journal entry, and repeats without duplicates', async () => {
    const endUserId = `eu_${ulid()}`;
    const first = await repository.startForOrganization({
      organizationId: ORG_A,
      endUserId,
      reference: 'SUPPORT-100',
      actorUserId: ADMIN_ID,
      requestId: 'req_erasure_1',
      occurredAt: NOW,
    });

    expect(first.kind).toBe('started');
    if (first.kind !== 'started') throw new Error('expected started');
    expect(first.created).toBe(true);
    expect(first.status).toBe('in_progress');

    const second = await repository.startForOrganization({
      organizationId: ORG_A,
      endUserId,
      reference: 'SUPPORT-101',
      actorUserId: OWNER_ID,
      requestId: 'req_erasure_2',
      occurredAt: NOW,
    });
    expect(second).toEqual({
      kind: 'started',
      operationId: first.operationId,
      status: 'in_progress',
      created: false,
      createdAt: first.createdAt,
    });

    const workflows = await pool.query<{
      operation_id: string;
      requested_by: string;
      reason: string;
    }>(
      `SELECT operation_id, requested_by, reason
       FROM end_user_erasure_workflows WHERE organization_id = $1`,
      [ORG_A],
    );
    expect(workflows.rows).toEqual([
      {
        operation_id: first.operationId,
        requested_by: ADMIN_ID,
        reason: 'SUPPORT-100',
      },
    ]);

    const audits = await pool.query<{
      actor_user_account_id: string;
      actor_source: string;
      action: string;
      target_type: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT actor_user_account_id, actor_source, action, target_type, detail
       FROM organization_audit_events WHERE organization_id = $1`,
      [ORG_A],
    );
    expect(audits.rows).toEqual([
      {
        actor_user_account_id: ADMIN_ID,
        actor_source: 'authenticated_user',
        action: 'organization.end_user_erasure_started',
        target_type: 'organization',
        detail: { operationId: first.operationId },
      },
    ]);
    expect(JSON.stringify(audits.rows)).not.toContain(endUserId);
    expect(JSON.stringify(audits.rows)).not.toContain('SUPPORT-100');

    // security_journal is append-only across tests, so match this unique endUserId.
    const journal = await pool.query<{
      act: string;
      organization_id: string;
      state: Record<string, unknown>;
    }>(
      `SELECT act, organization_id, state FROM security_journal
       WHERE organization_id = $1 AND act = 'customer_end_user.erasure_started'
         AND state->>'endUserId' = $2`,
      [ORG_A, endUserId],
    );
    expect(journal.rows).toEqual([
      {
        act: 'customer_end_user.erasure_started',
        organization_id: ORG_A,
        state: { endUserId, operationId: first.operationId },
      },
    ]);
  });

  it('isolates two organizations using the same end-user id', async () => {
    const sharedEndUserId = `eu_${ulid()}`;
    const orgA = await repository.startForOrganization({
      organizationId: ORG_A,
      endUserId: sharedEndUserId,
      reference: 'ORG-A-TICKET',
      actorUserId: OWNER_ID,
      requestId: 'req_org_a',
      occurredAt: NOW,
    });
    const orgB = await repository.startForOrganization({
      organizationId: ORG_B,
      endUserId: sharedEndUserId,
      reference: 'ORG-B-TICKET',
      actorUserId: OWNER_ID,
      requestId: 'req_org_b',
      occurredAt: NOW,
    });

    expect(orgA.kind).toBe('started');
    expect(orgB.kind).toBe('started');
    if (orgA.kind !== 'started' || orgB.kind !== 'started') {
      throw new Error('expected both workflows to start');
    }
    expect(orgA.operationId).not.toBe(orgB.operationId);
    await expect(
      repository.findForOrganization(ORG_A, orgA.operationId),
    ).resolves.toMatchObject({ operationId: orgA.operationId });
    await expect(
      repository.findForOrganization(ORG_B, orgA.operationId),
    ).resolves.toBeUndefined();
    await expect(
      repository.findForOrganization(ORG_A, orgB.operationId),
    ).resolves.toBeUndefined();
  });

  it('rolls back the workflow, steps, and journal entry when the audit insert fails', async () => {
    const endUserId = `eu_${ulid()}`;
    const base = new PostgresOrganizationAuditRecorder();
    const failing = repositoryWithAudit({
      stamp: base.stamp.bind(base),
      findActiveAccountId: base.findActiveAccountId.bind(base),
      record: async () => {
        throw new Error('simulated audit failure');
      },
    });

    await expect(
      failing.startForOrganization({
        organizationId: ORG_A,
        endUserId,
        reference: 'SUPPORT-ROLLBACK',
        actorUserId: OWNER_ID,
        requestId: 'req_rollback',
        occurredAt: NOW,
      }),
    ).rejects.toThrow('simulated audit failure');

    expect(
      (
        await pool.query(
          `SELECT operation_id FROM end_user_erasure_workflows
           WHERE organization_id = $1 AND end_user_id = $2`,
          [ORG_A, endUserId],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (await pool.query(`SELECT step_name FROM end_user_erasure_steps`))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query(
          `SELECT id FROM security_journal
           WHERE organization_id = $1 AND act = 'customer_end_user.erasure_started'
             AND state->>'endUserId' = $2`,
          [ORG_A, endUserId],
        )
      ).rowCount,
    ).toBe(0);
  });

  it('refuses a member and a start queued behind a committed manager demotion', async () => {
    const endUserId = `eu_${ulid()}`;
    await expect(
      repository.startForOrganization({
        organizationId: ORG_A,
        endUserId,
        reference: 'MEMBER-TRY',
        actorUserId: MEMBER_ID,
        requestId: 'req_member',
        occurredAt: NOW,
      }),
    ).resolves.toEqual({ kind: 'caller_not_authorized' });

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const holderPid = await holder
        .query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        .then(({ rows }) => rows[0]?.pid);
      await holder.query(
        'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
        [ORG_A],
      );
      await holder.query(
        `UPDATE organization_members SET role = 'member'
         WHERE organization_id = $1 AND user_account_id = $2`,
        [ORG_A, ADMIN_ID],
      );
      const pending = repository.startForOrganization({
        organizationId: ORG_A,
        endUserId,
        reference: 'DEMOTED-TRY',
        actorUserId: ADMIN_ID,
        requestId: 'req_demoted',
        occurredAt: NOW,
      });
      if (holderPid === undefined) throw new Error('missing PostgreSQL pid');
      await waitForBlockedBy(pool, holderPid);
      await holder.query('COMMIT');

      await expect(pending).resolves.toEqual({
        kind: 'caller_not_authorized',
      });
      expect(
        (
          await pool.query(
            `SELECT operation_id FROM end_user_erasure_workflows
             WHERE organization_id = $1 AND end_user_id = $2`,
            [ORG_A, endUserId],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await pool.query(
            `SELECT id FROM organization_audit_events WHERE organization_id = $1`,
            [ORG_A],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});
