import { createHash, randomBytes } from 'node:crypto';

import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import type {
  AcceptOrganizationInvitationResult,
  CreateOrganizationInvitationResult,
  RevokeOrganizationInvitationResult,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import { PostgresOrganizationInvitationAcceptRepository } from '@/modules/identity/invitations/infrastructure/postgres-organization-invitation-accept.repository';
import { PostgresOrganizationInvitationCreateRepository } from '@/modules/identity/invitations/infrastructure/postgres-organization-invitation-create.repository';
import { PostgresOrganizationInvitationRevokeRepository } from '@/modules/identity/invitations/infrastructure/postgres-organization-invitation-revoke.repository';
import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';
import { createDatabaseTestEmailOutbox } from '../../shared/email-outbox';

const ORGANIZATION_ID = 'org_acme';
const OTHER_ORGANIZATION_ID = 'org_other';
const INVITED_EMAIL = 'invitee@example.com';
const NOW = new Date('2026-09-21T12:00:00.000Z');

const EXPIRES_AT = new Date('2026-09-22T12:00:00.000Z');

type AccountStatus = 'pending_verification' | 'active' | 'disabled';
type MembershipStatus = 'active' | 'disabled';

let pool: Pool;
let client: IdentityFixtureClient;
let creations: PostgresOrganizationInvitationCreateRepository;
let acceptances: PostgresOrganizationInvitationAcceptRepository;
let revocations: PostgresOrganizationInvitationRevokeRepository;

function userId(): string {
  return `usr_${ulid()}`;
}

function invitationId(): string {
  return `oiv_${ulid()}`;
}

function tokenHash(): string {
  return createHash('sha256')
    .update(randomBytes(32).toString('base64url'), 'utf8')
    .digest('hex');
}

async function seedOrganization(
  id: string,
  status: 'active' | 'suspended' = 'active',
): Promise<void> {
  await pool.query(
    'INSERT INTO organizations (id, name, status) VALUES ($1, $2, $3)',
    [id, `Organization ${id}`, status],
  );
}

async function seedAccount(options: {
  readonly email: string;
  readonly status?: AccountStatus;
  readonly withIdentity?: boolean;
}): Promise<string> {
  const id = userId();
  const { email, status = 'active', withIdentity = true } = options;

  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)`,
    [id, `user-${id.slice(4, 16).toLowerCase()}`, status, NOW],
  );

  if (withIdentity) {
    await pool.query(
      `INSERT INTO auth_identities (
         id, user_account_id, provider, canonical_email, password_hash,
         created_at, updated_at
       ) VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
      [`auth_${ulid()}`, id, email, ARGON2ID_DUMMY_HASH, NOW],
    );
  }

  return id;
}

async function seedMembership(options: {
  readonly organizationId: string;
  readonly userAccountId: string;
  readonly role: OrganizationMembershipRole;
  readonly status: MembershipStatus;
}): Promise<void> {
  await pool.query(
    `INSERT INTO organization_members (
       organization_id, user_account_id, role, status, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $5)`,
    [
      options.organizationId,
      options.userAccountId,
      options.role,
      options.status,
      NOW,
    ],
  );
}

function acceptContext(accepterId: string) {
  return createRequestContext({
    requestId: `req_${ulid()}`,
    receivedAt: NOW,
    deadlineMs: 5_000,
    userId: accepterId,
    scopes: [],
  });
}

async function invite(options: {
  readonly inviterId: string;
  readonly email?: string;
  readonly role?: OrganizationMembershipRole;
  readonly tokenHash?: string;
  readonly organizationId?: string;
  readonly invitationId?: string;
}): Promise<CreateOrganizationInvitationResult> {
  const organizationId = options.organizationId ?? ORGANIZATION_ID;
  return creations.createInvitation({
    context: createRequestContext({
      requestId: `req_${ulid()}`,
      receivedAt: NOW,
      deadlineMs: 5_000,
      organizationId,
      userId: options.inviterId,
      scopes: [],
    }),
    invitationId: options.invitationId ?? invitationId(),
    organizationId,
    email: options.email ?? INVITED_EMAIL,
    role: options.role ?? 'member',
    invitedBy: options.inviterId,
    tokenHash: options.tokenHash ?? tokenHash(),
    expiresAt: EXPIRES_AT,
    emailDelivery: {
      token: 'raw-invite-token',
      createdAt: NOW,
    },
    now: NOW,
  });
}

async function accept(options: {
  readonly accepterId: string;
  readonly tokenHash: string;
  readonly now?: Date;
}): Promise<AcceptOrganizationInvitationResult> {
  return acceptances.acceptInvitation({
    context: acceptContext(options.accepterId),
    userId: options.accepterId,
    tokenHash: options.tokenHash,
    now: options.now ?? NOW,
  });
}

async function revoke(options: {
  readonly actorId: string;
  readonly invitationId: string;
  readonly organizationId?: string;
  readonly now?: Date;
}): Promise<RevokeOrganizationInvitationResult> {
  const organizationId = options.organizationId ?? ORGANIZATION_ID;
  return revocations.revokeInvitation({
    context: createRequestContext({
      requestId: `req_${ulid()}`,
      receivedAt: options.now ?? NOW,
      deadlineMs: 5_000,
      organizationId,
      userId: options.actorId,
      scopes: [],
    }),
    actorUserId: options.actorId,
    organizationId,
    invitationId: options.invitationId,
    now: options.now ?? NOW,
  });
}

async function insertInvitationRow(row: {
  readonly id: string;
  readonly organizationId: string;
  readonly email: string;
  readonly role: string;
  readonly invitedBy: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}): Promise<void> {
  await pool.query(
    `INSERT INTO organization_invitations (
       id, organization_id, email, role, invited_by, token_hash,
       expires_at, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      row.id,
      row.organizationId,
      row.email,
      row.role,
      row.invitedBy,
      row.tokenHash,
      row.expiresAt,
      row.createdAt,
    ],
  );
}

async function openInvitations(organizationId = ORGANIZATION_ID) {
  const result = await pool.query<{
    id: string;
    email: string;
    role: OrganizationMembershipRole;
    token_hash: string;
  }>(
    `SELECT id, email, role, token_hash
     FROM organization_invitations
     WHERE organization_id = $1 AND consumed_at IS NULL
     ORDER BY created_at`,
    [organizationId],
  );
  return result.rows;
}

async function membershipRow(organizationId: string, userAccountId: string) {
  const result = await pool.query<{
    role: OrganizationMembershipRole;
    status: MembershipStatus;
  }>(
    `SELECT role, status FROM organization_members
     WHERE organization_id = $1 AND user_account_id = $2`,
    [organizationId, userAccountId],
  );
  return result.rows[0];
}

async function seedInviterOwner(): Promise<string> {
  const inviterId = await seedAccount({ email: 'owner@example.com' });
  await seedMembership({
    organizationId: ORGANIZATION_ID,
    userAccountId: inviterId,
    role: 'owner',
    status: 'active',
  });
  return inviterId;
}

async function invitationByHash(tokenHash: string) {
  const result = await pool.query<{ consumed_at: Date | null }>(
    'SELECT consumed_at FROM organization_invitations WHERE token_hash = $1',
    [tokenHash],
  );
  return result.rows[0];
}

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresIdentityClient(testDatabaseUrl());
  const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
  creations = new PostgresOrganizationInvitationCreateRepository(
    client,
    createDatabaseTestEmailOutbox(secrets),
  );
  acceptances = new PostgresOrganizationInvitationAcceptRepository(client);
  revocations = new PostgresOrganizationInvitationRevokeRepository(client);
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await seedOrganization(ORGANIZATION_ID);
});

describe('organization invitation against PostgreSQL', () => {
  let inviterId: string;

  beforeEach(async () => {
    inviterId = await seedInviterOwner();
  });

  it('invites an email with no AIHUB User Account', async () => {
    const result = await invite({ inviterId });

    expect(result.kind).toBe('created');
    expect(await openInvitations()).toHaveLength(1);
  });

  it('invites an account that holds no membership', async () => {
    await seedAccount({ email: INVITED_EMAIL });

    expect((await invite({ inviterId })).kind).toBe('created');
    expect(await openInvitations()).toHaveLength(1);
  });

  it('invites an account that is still pending verification', async () => {
    await seedAccount({ email: INVITED_EMAIL, status: 'pending_verification' });

    expect((await invite({ inviterId })).kind).toBe('created');
    expect(await openInvitations()).toHaveLength(1);
  });

  it('invites a disabled account without disclosing its state', async () => {
    await seedAccount({ email: INVITED_EMAIL, status: 'disabled' });

    expect((await invite({ inviterId })).kind).toBe('created');
  });

  it('invites an email whose membership is disabled', async () => {
    const invitedId = await seedAccount({ email: INVITED_EMAIL });
    await seedMembership({
      organizationId: ORGANIZATION_ID,
      userAccountId: invitedId,
      role: 'admin',
      status: 'disabled',
    });

    expect((await invite({ inviterId })).kind).toBe('created');
  });

  it('reports a conflict for an active membership in the target organization', async () => {
    const invitedId = await seedAccount({ email: INVITED_EMAIL });
    await seedMembership({
      organizationId: ORGANIZATION_ID,
      userAccountId: invitedId,
      role: 'member',
      status: 'active',
    });

    expect((await invite({ inviterId })).kind).toBe('member_exists');
    expect(await openInvitations()).toHaveLength(0);
  });

  it('does not treat an active membership in another organization as a conflict', async () => {
    await seedOrganization(OTHER_ORGANIZATION_ID);
    const invitedId = await seedAccount({ email: INVITED_EMAIL });
    await seedMembership({
      organizationId: OTHER_ORGANIZATION_ID,
      userAccountId: invitedId,
      role: 'owner',
      status: 'active',
    });

    expect((await invite({ inviterId })).kind).toBe('created');
  });

  it('closes the previous open invitation when the same email is invited again', async () => {
    const first = tokenHash();
    const second = tokenHash();

    await invite({ inviterId, tokenHash: first, role: 'member' });
    await invite({ inviterId, tokenHash: second, role: 'admin' });

    const open = await openInvitations();
    expect(open).toHaveLength(1);
    expect(open[0]?.token_hash).toBe(second);
    expect(open[0]?.role).toBe('admin');
    expect((await invitationByHash(first))?.consumed_at).not.toBeNull();
  });

  it('rejects a second open invitation for the same organization and email', async () => {
    await invite({ inviterId });

    await expect(
      insertInvitationRow({
        id: invitationId(),
        organizationId: ORGANIZATION_ID,
        email: INVITED_EMAIL,
        role: 'member',
        invitedBy: inviterId,
        tokenHash: tokenHash(),
        expiresAt: EXPIRES_AT,
        createdAt: NOW,
      }),
    ).rejects.toThrow(/organization_invitations_one_open/);
  });

  it.each([
    ['a malformed token hash', { token_hash: 'not-a-sha-256-hash' }],
    ['an unknown role', { role: 'superuser' }],
    ['an expiry at or before creation', { expires_at: NOW }],
  ])('rejects %s durably', async (_label, overrides) => {
    const row = {
      id: invitationId(),
      organization_id: ORGANIZATION_ID,
      email: INVITED_EMAIL,
      role: 'member',
      invited_by: inviterId,
      token_hash: tokenHash(),
      expires_at: EXPIRES_AT,
      created_at: NOW,
      ...overrides,
    };

    // 23514 is check_violation: the row must be refused by a constraint, not
    // by a typo or a dropped connection.
    await expect(
      insertInvitationRow({
        id: row.id,
        organizationId: row.organization_id,
        email: row.email,
        role: row.role,
        invitedBy: row.invited_by,
        tokenHash: row.token_hash,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
      }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('organization invitation revocation against PostgreSQL', () => {
  let inviterId: string;

  beforeEach(async () => {
    inviterId = await seedInviterOwner();
  });

  /**
   * Every revocation test invites first, and `createInvitation` writes its own
   * `invitation.sent` event against the same target. Reading these ordered and
   * whole is what keeps the setup event from being mistaken for the revocation
   * one, and it lets a test assert that a no-op revocation appended nothing.
   * The production audit read orders by `occurred_at, id`; this test orders by
   * id to keep the events it inspects stable for its single-process fixtures.
   */
  async function invitationAuditEvents(
    ...targetIds: readonly string[]
  ): Promise<
    ReadonlyArray<{
      action: string;
      outcome: string;
      target_id: string;
      target_label: string;
      detail: Record<string, unknown> | null;
    }>
  > {
    const result = await pool.query<{
      action: string;
      outcome: string;
      target_id: string;
      target_label: string;
      detail: Record<string, unknown> | null;
    }>(
      `SELECT action, outcome, target_id, target_label, detail
       FROM organization_audit_events
       WHERE target_type = 'invitation' AND target_id = ANY($1)
       ORDER BY id ASC`,
      [[...targetIds]],
    );
    // A sent or resent event also names the Email Delivery Request it queued
    // (#441). Its value is minted per run, and invitation-email-outbox.spec.ts
    // asserts it against the request row, so only those events drop it here. A
    // revocation event keeps its whole detail.
    return result.rows.map((row) => {
      const names =
        row.action === 'invitation.sent' || row.action === 'invitation.resent';
      if (row.detail === null || !names) return row;
      const { emailDeliveryRequestId: _requestId, ...detail } = row.detail;
      return { ...row, detail };
    });
  }

  it('closes an open invitation and records the applied audit event', async () => {
    const id = invitationId();
    const token = tokenHash();
    await invite({ inviterId, invitationId: id, tokenHash: token });

    await expect(
      revoke({ actorId: inviterId, invitationId: id }),
    ).resolves.toEqual({ kind: 'closed' });

    expect((await invitationByHash(token))?.consumed_at).not.toBeNull();
    // The whole sequence, not just the last row: the revocation has to append
    // to the invitation's history rather than stand in for the invite.
    expect(await invitationAuditEvents(id)).toEqual([
      {
        action: 'invitation.sent',
        outcome: 'applied',
        target_id: id,
        target_label: INVITED_EMAIL,
        detail: { role: 'member' },
      },
      {
        action: 'invitation.revoked',
        outcome: 'applied',
        target_id: id,
        target_label: INVITED_EMAIL,
        detail: { role: 'member' },
      },
    ]);
  });

  it('returns a retry-safe no-op for an already closed or expired invitation', async () => {
    const closedId = invitationId();
    const closedToken = tokenHash();
    await invite({ inviterId, invitationId: closedId, tokenHash: closedToken });
    await pool.query(
      'UPDATE organization_invitations SET consumed_at = $2 WHERE id = $1',
      [closedId, NOW],
    );

    const expiredId = invitationId();
    const expiredToken = tokenHash();
    await insertInvitationRow({
      id: expiredId,
      organizationId: ORGANIZATION_ID,
      email: 'expired@example.com',
      role: 'member',
      invitedBy: inviterId,
      tokenHash: expiredToken,
      expiresAt: new Date(NOW.getTime() - 1_000),
      createdAt: new Date(NOW.getTime() - 2_000),
    });

    await expect(
      revoke({
        actorId: inviterId,
        invitationId: closedId,
      }),
    ).resolves.toEqual({ kind: 'closed' });
    await expect(
      revoke({
        actorId: inviterId,
        invitationId: expiredId,
      }),
    ).resolves.toEqual({ kind: 'closed' });

    // Neither retry-safe no-op writes anything, so the only event standing is
    // the one the closed invitation's own invite left behind. The expired one
    // was inserted directly and never had an event at all.
    const audit = await invitationAuditEvents(closedId, expiredId);
    expect(
      audit.map(({ action, target_id }) => ({ action, target_id })),
    ).toEqual([{ action: 'invitation.sent', target_id: closedId }]);
  });

  it('hides unknown and foreign invitation identifiers as not_found', async () => {
    await expect(
      revoke({
        actorId: inviterId,
        invitationId: invitationId(),
      }),
    ).resolves.toEqual({ kind: 'not_found' });

    await seedOrganization(OTHER_ORGANIZATION_ID);
    const otherInviter = await seedAccount({
      email: 'other-owner@example.com',
    });
    await seedMembership({
      organizationId: OTHER_ORGANIZATION_ID,
      userAccountId: otherInviter,
      role: 'owner',
      status: 'active',
    });
    const foreignId = invitationId();
    await invite({
      inviterId: otherInviter,
      organizationId: OTHER_ORGANIZATION_ID,
      invitationId: foreignId,
      email: 'foreign@example.com',
    });

    await expect(
      revoke({
        actorId: inviterId,
        invitationId: foreignId,
      }),
    ).resolves.toEqual({ kind: 'not_found' });
  });

  it('denies an admin from revoking a higher-role invitation and records the denial', async () => {
    const adminId = await seedAccount({ email: 'admin@example.com' });
    await seedMembership({
      organizationId: ORGANIZATION_ID,
      userAccountId: adminId,
      role: 'admin',
      status: 'active',
    });
    const id = invitationId();
    await invite({ inviterId, invitationId: id, role: 'admin' });

    await expect(
      revoke({ actorId: adminId, invitationId: id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await openInvitations())[0]?.id).toBe(id);

    const audit = await invitationAuditEvents(id);
    expect(audit.map(({ outcome, detail }) => ({ outcome, detail }))).toEqual([
      { outcome: 'applied', detail: { role: 'admin' } },
      {
        outcome: 'denied',
        detail: { role: 'admin', denial: 'insufficient_authority' },
      },
    ]);
  });

  it('denies a member on a real target without changing the invitation', async () => {
    const memberId = await seedAccount({ email: 'member@example.com' });
    await seedMembership({
      organizationId: ORGANIZATION_ID,
      userAccountId: memberId,
      role: 'member',
      status: 'active',
    });
    const id = invitationId();
    const token = tokenHash();
    await invite({ inviterId, invitationId: id, tokenHash: token });

    await expect(
      revoke({ actorId: memberId, invitationId: id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await invitationByHash(token))?.consumed_at).toBeNull();
  });

  it('rejects a suspended organization before reading its invitation', async () => {
    const id = invitationId();
    const token = tokenHash();
    await invite({ inviterId, invitationId: id, tokenHash: token });
    await pool.query(
      `UPDATE organizations SET status = 'suspended' WHERE id = $1`,
      [ORGANIZATION_ID],
    );

    await expect(
      revoke({ actorId: inviterId, invitationId: id }),
    ).resolves.toEqual({ kind: 'organization_suspended' });
    expect((await invitationByHash(token))?.consumed_at).toBeNull();
  });

  it('waits for a concurrent invitation close before returning the retry-safe result', async () => {
    const id = invitationId();
    const token = tokenHash();
    await invite({ inviterId, invitationId: id, tokenHash: token });

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const holderPid = await holder
        .query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        .then(({ rows }) => rows[0]?.pid);
      await holder.query(
        'SELECT id FROM organization_invitations WHERE id = $1 FOR UPDATE',
        [id],
      );

      let settled = false;
      const revocation = revoke({
        actorId: inviterId,
        invitationId: id,
      }).then((result) => {
        settled = true;
        return result;
      });

      await waitForBlockedBy(pool, holderPid);
      expect(settled).toBe(false);

      await holder.query(
        `UPDATE organization_invitations SET consumed_at = $2
         WHERE id = $1 AND consumed_at IS NULL`,
        [id, NOW],
      );
      await holder.query('COMMIT');

      await expect(revocation).resolves.toEqual({ kind: 'closed' });
      expect((await invitationByHash(token))?.consumed_at).not.toBeNull();
    } finally {
      holder.release(true);
    }
  });
});

describe('organization invitation acceptance against PostgreSQL', () => {
  let inviterId: string;
  let token: string;

  beforeEach(async () => {
    inviterId = await seedInviterOwner();
    token = tokenHash();
  });

  it('creates the membership with the invited role and consumes the token', async () => {
    await invite({ inviterId, tokenHash: token, role: 'admin' });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });

    const result = await accept({ accepterId, tokenHash: token });

    expect(result).toEqual({
      kind: 'accepted',
      organizationId: ORGANIZATION_ID,
      role: 'admin',
    });
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toEqual({
      role: 'admin',
      status: 'active',
    });
    expect((await invitationByHash(token))?.consumed_at).not.toBeNull();
  });

  it('reactivates a disabled membership with the invitation role, not the stale one', async () => {
    const accepterId = await seedAccount({ email: INVITED_EMAIL });
    await seedMembership({
      organizationId: ORGANIZATION_ID,
      userAccountId: accepterId,
      role: 'admin',
      status: 'disabled',
    });
    await invite({ inviterId, tokenHash: token, role: 'member' });

    const result = await accept({ accepterId, tokenHash: token });

    expect(result).toEqual({
      kind: 'accepted',
      organizationId: ORGANIZATION_ID,
      role: 'member',
    });
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toEqual({
      role: 'member',
      status: 'active',
    });
  });

  it('preserves an already-active membership role and still consumes the token', async () => {
    const accepterId = await seedAccount({ email: INVITED_EMAIL });
    await seedMembership({
      organizationId: ORGANIZATION_ID,
      userAccountId: accepterId,
      role: 'owner',
      status: 'active',
    });
    // The invite path rejects an active member, so this token can only come
    // from an invitation issued before that membership existed.
    await insertInvitationRow({
      id: invitationId(),
      organizationId: ORGANIZATION_ID,
      email: INVITED_EMAIL,
      role: 'member',
      invitedBy: inviterId,
      tokenHash: token,
      expiresAt: EXPIRES_AT,
      createdAt: NOW,
    });

    const result = await accept({ accepterId, tokenHash: token });

    expect(result).toEqual({
      kind: 'accepted',
      organizationId: ORGANIZATION_ID,
      role: 'owner',
    });
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toEqual({
      role: 'owner',
      status: 'active',
    });
    expect((await invitationByHash(token))?.consumed_at).not.toBeNull();
  });

  it('rejects an unknown token and writes nothing', async () => {
    const accepterId = await seedAccount({ email: INVITED_EMAIL });

    const result = await accept({
      accepterId,
      tokenHash: tokenHash(),
    });

    expect(result).toEqual({ kind: 'token_invalid' });
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toBeUndefined();
  });

  it('rejects an expired token without consuming it', async () => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });

    const result = await accept({
      accepterId,
      tokenHash: token,
      now: new Date(EXPIRES_AT.getTime() + 1_000),
    });

    expect(result).toEqual({ kind: 'token_invalid' });
    expect((await invitationByHash(token))?.consumed_at).toBeNull();
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toBeUndefined();
  });

  it('returns the same acceptance when the committed response was lost', async () => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });
    const first = await accept({ accepterId, tokenHash: token });

    const replay = await accept({ accepterId, tokenHash: token });

    expect(replay).toEqual(first);
    expect(replay).toEqual({
      kind: 'accepted',
      organizationId: ORGANIZATION_ID,
      role: 'member',
    });
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toEqual({
      role: 'member',
      status: 'active',
    });
    expect((await invitationByHash(token))?.consumed_at).not.toBeNull();
    const audit = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM organization_audit_events event
       JOIN organization_invitations invitation
         ON invitation.id = event.target_id
       WHERE invitation.token_hash = $1
         AND event.action = 'invitation.accepted'`,
      [token],
    );
    expect(audit.rows[0]?.count).toBe(1);
  });

  it('still refuses a consumed token replayed by another account', async () => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });
    const strangerId = await seedAccount({ email: 'stranger@example.com' });
    await accept({ accepterId, tokenHash: token });

    const stolen = await accept({ accepterId: strangerId, tokenHash: token });

    expect(stolen).toEqual({ kind: 'token_invalid' });
    expect(await membershipRow(ORGANIZATION_ID, strangerId)).toBeUndefined();
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toEqual({
      role: 'member',
      status: 'active',
    });
  });

  it('rejects a token superseded by a resend', async () => {
    const replacement = tokenHash();
    await invite({ inviterId, tokenHash: token });
    await invite({ inviterId, tokenHash: replacement });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });

    expect(await accept({ accepterId, tokenHash: token })).toEqual({
      kind: 'token_invalid',
    });
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toBeUndefined();

    expect(await accept({ accepterId, tokenHash: replacement })).toEqual({
      kind: 'accepted',
      organizationId: ORGANIZATION_ID,
      role: 'member',
    });
  });

  it('rejects an attempt from another account and leaves the token valid', async () => {
    await invite({ inviterId, tokenHash: token });
    const strangerId = await seedAccount({ email: 'stranger@example.com' });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });

    const stolen = await accept({
      accepterId: strangerId,
      tokenHash: token,
    });

    expect(stolen).toEqual({ kind: 'token_invalid' });
    expect((await invitationByHash(token))?.consumed_at).toBeNull();
    // The rightful invitee can still redeem it.
    expect(await accept({ accepterId, tokenHash: token })).toEqual({
      kind: 'accepted',
      organizationId: ORGANIZATION_ID,
      role: 'member',
    });
  });

  it.each([
    ['a disabled account', 'disabled' as const],
    ['an account pending verification', 'pending_verification' as const],
  ])('rejects %s without consuming the token', async (_label, status) => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL, status });

    const result = await accept({ accepterId, tokenHash: token });

    expect(result).toEqual({ kind: 'token_invalid' });
    expect((await invitationByHash(token))?.consumed_at).toBeNull();
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toBeUndefined();
  });

  it('rejects acceptance into a suspended organization without consuming anything', async () => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });
    await pool.query(
      `UPDATE organizations SET status = 'suspended' WHERE id = $1`,
      [ORGANIZATION_ID],
    );

    const result = await accept({ accepterId, tokenHash: token });

    expect(result).toEqual({ kind: 'organization_suspended' });
    expect((await invitationByHash(token))?.consumed_at).toBeNull();
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toBeUndefined();
  });

  it('claims the invitation row, so a redemption blocks on the holder instead of reading around it', async () => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const holderPid = await holder
        .query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        .then(({ rows }) => rows[0]?.pid);
      await holder.query(
        `SELECT id FROM organization_invitations
         WHERE token_hash = $1 FOR UPDATE`,
        [token],
      );

      let settled = false;
      const redemption = accept({ accepterId, tokenHash: token }).then(
        (result) => {
          settled = true;
          return result;
        },
      );

      // Asked of the engine rather than of the clock: some backend must be
      // waiting on the holder. A repository that read the row without claiming
      // it would sail past and grant a second membership, and would never
      // appear here however slow the runner is.
      await waitForBlockedBy(pool, holderPid);
      expect(settled).toBe(false);

      await holder.query(
        `UPDATE organization_invitations SET consumed_at = $2
         WHERE token_hash = $1 AND consumed_at IS NULL`,
        [token, NOW],
      );
      await holder.query('COMMIT');

      // Released, it re-evaluates against the committed row and finds the
      // token spent rather than granting a second membership.
      await expect(redemption).resolves.toEqual({ kind: 'token_invalid' });
      expect(await membershipRow(ORGANIZATION_ID, accepterId)).toBeUndefined();
    } finally {
      holder.release(true);
    }
  });

  it('lets a closure that already locked the accepting account lock its Organization', async () => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });
    const holder = await pool.connect();
    let redemption: ReturnType<typeof accept> | undefined;
    try {
      await holder.query('BEGIN');
      const { rows } = await holder.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      await holder.query(
        'SELECT id FROM user_accounts WHERE id = $1 FOR UPDATE',
        [accepterId],
      );

      redemption = accept({ accepterId, tokenHash: token });
      await waitForBlockedBy(pool, rows[0]?.pid);
      await holder.query(
        'SELECT id FROM organizations WHERE id = $1 FOR UPDATE NOWAIT',
        [ORGANIZATION_ID],
      );
      await holder.query(
        "UPDATE user_accounts SET status = 'closed' WHERE id = $1",
        [accepterId],
      );
      await holder.query('COMMIT');

      await expect(redemption).resolves.toEqual({ kind: 'token_invalid' });
      expect((await invitationByHash(token))?.consumed_at).toBeNull();
      expect(await membershipRow(ORGANIZATION_ID, accepterId)).toBeUndefined();
    } finally {
      holder.release(true);
      await redemption?.catch(() => undefined);
    }
  });

  it('grants once and converges same-account retries when four race for the token', async () => {
    await invite({ inviterId, tokenHash: token });
    const accepterId = await seedAccount({ email: INVITED_EMAIL });

    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => accept({ accepterId, tokenHash: token })),
    );

    // Waiters see the committed acceptance and converge to the same result;
    // the durable mutation still happened exactly once.
    expect(outcomes).toHaveLength(4);
    expect(outcomes.every((outcome) => outcome.kind === 'accepted')).toBe(true);
    expect(await membershipRow(ORGANIZATION_ID, accepterId)).toEqual({
      role: 'member',
      status: 'active',
    });
    const audit = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM organization_audit_events event
       JOIN organization_invitations invitation
         ON invitation.id = event.target_id
       WHERE invitation.token_hash = $1
         AND event.action = 'invitation.accepted'`,
      [token],
    );
    expect(audit.rows[0]?.count).toBe(1);
    expect((await invitationByHash(token))?.consumed_at).not.toBeNull();
  });

  it('rolls the supersede back when the replacement cannot be inserted', async () => {
    const replaced = tokenHash();
    await invite({ inviterId, tokenHash: replaced });
    const collidingId = (await openInvitations())[0]?.id as string;

    // Reusing the existing invitation id makes the insert fail after the
    // previous invitation has already been closed, so only an atomic resend
    // leaves the original usable.
    await expect(
      invite({ inviterId, invitationId: collidingId }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    expect((await invitationByHash(replaced))?.consumed_at).toBeNull();
    expect(await openInvitations()).toHaveLength(1);
  });
});
