import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import { replaySecurityJournalAct } from '@/cli/commands/restore/security-journal-reapply-acts';
import { netSecurityJournalEntries } from '@/cli/commands/restore/security-journal-reapply-netting';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalPlanItem,
} from '@/cli/commands/restore/security-journal-reapply-types';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

const ORGANIZATION_ID = 'org_security_journal_membership';
const ACTOR_ID = `usr_${ulid()}`;
const NOW = new Date('2026-12-20T09:00:00.000Z');

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;

beforeAll(() => {
  pool = createTestPool();
  client = createFixturePrismaClient(testDatabaseUrl());
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, 'journal-operator', 'active', $2, $2)`,
    [ACTOR_ID, NOW],
  );
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm,
       max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
     VALUES ($1, 'Journal Membership', 'active', ARRAY[]::text[], 60, 5, 100, false, $2, $2)`,
    [ORGANIZATION_ID, NOW],
  );
});

async function account(
  username: string,
  status: 'active' | 'disabled' = 'active',
): Promise<string> {
  const id = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)`,
    [id, username, status, NOW],
  );
  return id;
}

async function member(
  userId: string,
  role: 'owner' | 'admin' | 'member',
  status: 'active' | 'disabled' = 'active',
): Promise<void> {
  await pool.query(
    `INSERT INTO organization_members (organization_id, user_account_id, role, status)
     VALUES ($1, $2, $3, $4)`,
    [ORGANIZATION_ID, userId, role, status],
  );
}

function record(
  act: SecurityJournalPayloadRecord['entry']['act'],
  userAccountId: string | null,
  state: Record<string, unknown>,
): SecurityJournalPayloadRecord {
  return {
    database: 'aihub',
    id: `sj_${ulid()}`,
    recordedAt: '2026-12-20T09:00:00.123456Z',
    entry: {
      act,
      organizationId: ORGANIZATION_ID,
      ...(userAccountId === null ? {} : { userAccountId }),
      state,
    } as SecurityJournalPayloadRecord['entry'],
  };
}

async function replay(
  value: SecurityJournalPayloadRecord,
  changes: readonly {
    readonly userAccountId: string;
    readonly role: 'owner' | 'admin' | 'member' | null;
  }[],
  apply = true,
  ownershipTransfer?: {
    readonly previousOwnerId: string;
    readonly newOwnerId: string;
  },
) {
  const item: SecurityJournalPlanItem = {
    record: value,
    outcome: 'apply',
    reason: 'net_membership_state',
    ...(changes.length === 1 && changes[0] !== undefined
      ? { finalRole: changes[0].role }
      : { membershipChanges: changes }),
  };
  if (ownershipTransfer !== undefined) {
    return await replaySecurityJournalAct(
      client,
      {
        ...item,
        membershipChanges: changes,
      },
      ACTOR_ID,
      apply,
    );
  }
  return await replaySecurityJournalAct(client, item, ACTOR_ID, apply);
}

async function snapshot() {
  const members = await pool.query<{
    user_account_id: string;
    role: string;
    status: string;
  }>(
    `SELECT user_account_id, role, status FROM organization_members
     WHERE organization_id = $1 ORDER BY user_account_id`,
    [ORGANIZATION_ID],
  );
  const audits = await pool.query<{
    action: string;
    outcome: string;
    detail: Record<string, unknown>;
  }>(
    `SELECT action, outcome, detail FROM organization_audit_events
     WHERE organization_id = $1 ORDER BY occurred_at, id`,
    [ORGANIZATION_ID],
  );
  const journal = await pool.query<{
    act: string;
    organization_id: string;
    user_account_id: string | null;
    state: Record<string, unknown>;
    shipped_at: Date | null;
  }>(
    `SELECT act, organization_id, user_account_id, state, shipped_at
     FROM security_journal WHERE organization_id = $1 ORDER BY id`,
    [ORGANIZATION_ID],
  );
  return { members: members.rows, audits: audits.rows, journal: journal.rows };
}

async function runChain(
  records: readonly SecurityJournalPayloadRecord[],
  output: string[] = [],
  apply = true,
) {
  const directory = mkdtempSync(join(tmpdir(), 'security-journal-membership-'));
  const fence = join(directory, 'fence');
  writeFileSync(
    fence,
    'restore_point=2026-12-20T09:00:00.000Z\nfence_time=2026-12-20T09:10:00.000Z\n',
  );
  try {
    return await runSecurityJournalReapplyCommand({
      databaseUrl: testDatabaseUrl(),
      database: 'aihub',
      actor: 'journal-operator',
      since: '2026-12-20T09:00:00.000Z',
      apply,
      allowEmpty: false,
      payload: records
        .map(({ database, id, recordedAt, entry }) =>
          JSON.stringify({
            database,
            id,
            act: entry.act,
            organization_id: entry.organizationId ?? null,
            user_account_id: entry.userAccountId ?? null,
            recorded_at: recordedAt,
            state: entry.state,
          }),
        )
        .join('\n'),
      client,
      env: { AIHUB_RESTORE_FENCE_MARKER: fence },
      emit: (line) => output.push(line),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function transferPair(a: string, b: string, c: string) {
  return [
    record('membership.ownership_transferred', null, {
      previousOwnerId: a,
      newOwnerId: b,
    }),
    {
      ...record('membership.ownership_transferred', null, {
        previousOwnerId: b,
        newOwnerId: c,
      }),
      recordedAt: '2026-12-20T09:00:00.123457Z',
    },
  ] as const;
}

async function expectChainFinal(
  a: string,
  b: string,
  c: string,
  records: readonly SecurityJournalPayloadRecord[],
): Promise<void> {
  await expect(runChain(records)).resolves.toEqual({ unresolved: 0 });
  const afterFirstRun = await snapshot();
  expect(afterFirstRun.members).toEqual(
    [
      { user_account_id: a, role: 'admin', status: 'active' },
      { user_account_id: b, role: 'admin', status: 'active' },
      { user_account_id: c, role: 'owner', status: 'active' },
    ].sort((left, right) =>
      left.user_account_id.localeCompare(right.user_account_id),
    ),
  );
  await expect(runChain(records)).resolves.toEqual({ unresolved: 0 });
  expect(await snapshot()).toEqual(afterFirstRun);
}

describe('security journal membership replay (real Postgres)', () => {
  it('previews every membership state and transfer without changing rows, audits or journal', async () => {
    const owner = await account('owner');
    const admin = await account('admin');
    const activeMember = await account('active-member');
    const disabledMember = await account('disabled-member');
    const noMembership = await account('no-membership');
    const disabledAccount = await account('disabled-account', 'disabled');
    const absentAccount = `usr_${ulid()}`;
    await member(owner, 'owner');
    await member(admin, 'admin');
    await member(activeMember, 'member');
    await member(disabledMember, 'member', 'disabled');
    const before = await snapshot();
    const cases = [
      [
        record('membership.removed', admin, { role: 'admin' }),
        [{ userAccountId: admin, role: null }],
        'would_apply',
      ],
      [
        record('membership.role_demoted', admin, {
          fromRole: 'admin',
          toRole: 'member',
        }),
        [{ userAccountId: admin, role: 'member' }],
        'would_apply',
      ],
      [
        record('membership.role_promoted', admin, {
          fromRole: 'member',
          toRole: 'admin',
        }),
        [{ userAccountId: admin, role: 'admin' }],
        'already_satisfied',
      ],
      [
        record('membership.reactivated', noMembership, { role: 'member' }),
        [{ userAccountId: noMembership, role: 'member' }],
        'withdrawn',
      ],
      [
        record('membership.ownership_transferred', null, {
          previousOwnerId: owner,
          newOwnerId: activeMember,
        }),
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: activeMember, role: 'owner' },
        ],
        'would_apply',
      ],
      [
        record('membership.ownership_transferred', null, {
          previousOwnerId: owner,
          newOwnerId: noMembership,
        }),
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: noMembership, role: 'owner' },
        ],
        'would_apply',
      ],
      [
        record('membership.ownership_transferred', null, {
          previousOwnerId: owner,
          newOwnerId: disabledMember,
        }),
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: disabledMember, role: 'owner' },
        ],
        'would_apply',
      ],
      [
        record('membership.ownership_transferred', null, {
          previousOwnerId: owner,
          newOwnerId: disabledAccount,
        }),
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: disabledAccount, role: 'owner' },
        ],
        'unresolved',
      ],
      [
        record('membership.ownership_transferred', null, {
          previousOwnerId: owner,
          newOwnerId: absentAccount,
        }),
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: absentAccount, role: 'owner' },
        ],
        'unresolved',
      ],
      [
        record('membership.removed', owner, { role: 'owner' }),
        [{ userAccountId: owner, role: null }],
        'unresolved',
      ],
    ] as const;
    for (const [entry, changes, expected] of cases) {
      const result = await replay(
        entry,
        changes,
        false,
        entry.entry.act === 'membership.ownership_transferred'
          ? {
              previousOwnerId: entry.entry.state.previousOwnerId,
              newOwnerId: entry.entry.state.newOwnerId,
            }
          : undefined,
      );
      expect(result.outcome).toBe(expected);
      expect(await snapshot()).toEqual(before);
    }
  });

  it('removes an active membership with one stamped audit and marker; the second run is held', async () => {
    const owner = await account('owner');
    const admin = await account('admin');
    await member(owner, 'owner');
    await member(admin, 'admin');
    const entry = record('membership.removed', admin, { role: 'admin' });
    const changes = [{ userAccountId: admin, role: null }];

    await expect(replay(entry, changes, false)).resolves.toEqual({
      outcome: 'would_apply',
    });
    const preview = await snapshot();
    expect(preview.members).toContainEqual({
      user_account_id: admin,
      role: 'admin',
      status: 'active',
    });
    expect(preview.audits).toHaveLength(0);
    expect(preview.journal).toHaveLength(0);

    await expect(replay(entry, changes)).resolves.toEqual({
      outcome: 'applied',
    });
    const after = await snapshot();
    expect(after.members).toContainEqual({
      user_account_id: admin,
      role: 'admin',
      status: 'disabled',
    });
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]?.detail).toMatchObject({
      securityJournalEntryId: entry.id,
      securityJournalRecordedAt: entry.recordedAt,
    });
    expect(after.journal).toHaveLength(2);
    await expect(replay(entry, changes)).resolves.toEqual({ outcome: 'held' });
    expect(await snapshot()).toEqual(after);
  });

  it('demotes an active membership and does not raise a lone promotion', async () => {
    const owner = await account('owner');
    const admin = await account('admin');
    await member(owner, 'owner');
    await member(admin, 'admin');
    const demotion = record('membership.role_demoted', admin, {
      fromRole: 'owner',
      toRole: 'member',
    });
    const beforePreview = await snapshot();
    await expect(
      replay(demotion, [{ userAccountId: admin, role: 'member' }], false),
    ).resolves.toEqual({ outcome: 'would_apply' });
    expect(await snapshot()).toEqual(beforePreview);
    await expect(
      replay(demotion, [{ userAccountId: admin, role: 'member' }]),
    ).resolves.toEqual({ outcome: 'applied' });
    const afterDemotion = await snapshot();
    expect(afterDemotion.members).toContainEqual({
      user_account_id: admin,
      role: 'member',
      status: 'active',
    });

    const promotion = record('membership.role_promoted', admin, {
      fromRole: 'member',
      toRole: 'admin',
    });
    await expect(
      replay(promotion, [{ userAccountId: admin, role: 'admin' }]),
    ).resolves.toEqual({ outcome: 'already_satisfied' });
    expect((await snapshot()).members).toEqual(afterDemotion.members);
    expect((await snapshot()).audits).toEqual(afterDemotion.audits);
  });

  it('nets removal then reactivation to the lower active role', async () => {
    const owner = await account('owner');
    const admin = await account('admin');
    await member(owner, 'owner');
    await member(admin, 'admin');
    const removed = record('membership.removed', admin, { role: 'admin' });
    const reactivated = {
      ...record('membership.reactivated', admin, { role: 'member' }),
      recordedAt: '2026-12-20T09:00:00.123457Z',
    };
    const plan = netSecurityJournalEntries([removed, reactivated]);
    expect(plan.map(({ outcome }) => outcome)).toEqual(['cancelled', 'apply']);
    const final = plan[1];
    if (final === undefined) throw new Error('missing net membership entry');
    await expect(
      replay(reactivated, [{ userAccountId: admin, role: 'member' }]),
    ).resolves.toEqual({ outcome: 'applied' });
    expect((await snapshot()).members).toContainEqual({
      user_account_id: admin,
      role: 'member',
      status: 'active',
    });
  });

  it('replays owner to member then member to admin as a real owner demotion to admin', async () => {
    const owner = await account('owner');
    const secondOwner = await account('second-owner');
    await member(owner, 'owner');
    await member(secondOwner, 'owner');
    const demoted = record('membership.role_demoted', owner, {
      fromRole: 'owner',
      toRole: 'member',
    });
    const promoted = {
      ...record('membership.role_promoted', owner, {
        fromRole: 'member',
        toRole: 'admin',
      }),
      recordedAt: '2026-12-20T09:00:00.123457Z',
    };
    const plan = netSecurityJournalEntries([demoted, promoted]);
    const final = plan[1];
    if (final === undefined) throw new Error('missing final membership entry');
    expect(plan.map(({ outcome }) => outcome)).toEqual(['cancelled', 'apply']);
    expect(final.finalRole).toBe('admin');
    await expect(
      replay(promoted, [{ userAccountId: owner, role: 'admin' }]),
    ).resolves.toEqual({ outcome: 'applied' });
    const after = await snapshot();
    expect(after.members).toContainEqual({
      user_account_id: owner,
      role: 'admin',
      status: 'active',
    });
    expect(after.audits).toMatchObject([
      {
        action: 'membership.role_changed',
        detail: { fromRole: 'owner', toRole: 'admin' },
      },
    ]);
  });

  it('reports an absent or disabled restored membership as withdrawn and marks it settled', async () => {
    const owner = await account('owner');
    const absentMember = await account('absent-member');
    const disabledMember = await account('disabled-member');
    await member(owner, 'owner');
    await member(disabledMember, 'member', 'disabled');
    for (const userId of [absentMember, disabledMember]) {
      const entry = record('membership.reactivated', userId, {
        role: 'member',
      });
      await expect(
        replay(entry, [{ userAccountId: userId, role: 'member' }]),
      ).resolves.toMatchObject({
        outcome: 'withdrawn',
        organizationId: ORGANIZATION_ID,
      });
      const journal = await pool.query(
        'SELECT id FROM security_journal WHERE id = $1',
        [entry.id],
      );
      expect(journal.rowCount).toBe(1);
    }
    const after = await snapshot();
    expect(after.members).toContainEqual({
      user_account_id: disabledMember,
      role: 'member',
      status: 'disabled',
    });
    expect(after.audits).toEqual([]);
  });

  it('settles an account absent from the restored database as absent', async () => {
    const owner = await account('owner');
    const missingAccount = `usr_${ulid()}`;
    await member(owner, 'owner');
    const entry = record('membership.removed', missingAccount, {
      role: 'member',
    });
    await expect(
      replay(entry, [{ userAccountId: missingAccount, role: null }]),
    ).resolves.toEqual({ outcome: 'absent' });
    const after = await snapshot();
    expect(after.members).toEqual([
      { user_account_id: owner, role: 'owner', status: 'active' },
    ]);
    expect(after.audits).toEqual([]);
    expect(after.journal).toHaveLength(1);
  });

  it('lists withdrawn membership with ids, role and the authorized next step', async () => {
    const owner = await account('owner');
    const missingMembership = await account('missing-membership');
    await member(owner, 'owner');
    const entry = record('membership.reactivated', missingMembership, {
      role: 'member',
    });
    const lines: string[] = [];
    await expect(runChain([entry], lines)).resolves.toEqual({ unresolved: 0 });
    const withdrawal = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find(
        (line) =>
          line['event'] === 'security_journal_withdrawn_after_restore_point',
      );
    expect(withdrawal?.['entries']).toEqual([
      {
        entry_id: entry.id,
        organization_id: ORGANIZATION_ID,
        user_account_id: missingMembership,
        role: 'member',
        next_step: 'organization_owner_or_admin_invites_again',
      },
    ]);
    const contacts = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line['event'] === 'security_journal_contacts');
    expect(contacts?.['organizations']).toEqual([ORGANIZATION_ID]);
  });

  it('rolls back the marker when removing the last active owner', async () => {
    const owner = await account('owner');
    await member(owner, 'owner');
    const entry = record('membership.removed', owner, { role: 'owner' });
    await expect(
      replay(entry, [{ userAccountId: owner, role: null }]),
    ).resolves.toEqual({
      outcome: 'unresolved',
      reason: 'last_owner',
      organizationId: ORGANIZATION_ID,
    });
    const after = await snapshot();
    expect(after.members).toEqual([
      { user_account_id: owner, role: 'owner', status: 'active' },
    ]);
    expect(after.audits).toEqual([]);
    expect(after.journal).toEqual([]);
  });

  it('does not stop the next entry after a last-owner refusal', async () => {
    const owner = await account('owner');
    const admin = await account('admin');
    await member(owner, 'owner');
    await member(admin, 'admin');
    const refuseOwner = record('membership.removed', owner, { role: 'owner' });
    const removeAdmin = {
      ...record('membership.removed', admin, { role: 'admin' }),
      recordedAt: '2026-12-20T09:00:00.123457Z',
    };
    await expect(runChain([refuseOwner, removeAdmin])).rejects.toThrow(
      '1 unresolved',
    );
    const after = await snapshot();
    expect(after.members).toContainEqual({
      user_account_id: owner,
      role: 'owner',
      status: 'active',
    });
    expect(after.members).toContainEqual({
      user_account_id: admin,
      role: 'admin',
      status: 'disabled',
    });
    expect(after.journal).toHaveLength(2);
    expect(after.audits).toHaveLength(1);
  });

  it('transfers ownership to a new membership and stamps exactly one transfer audit', async () => {
    const owner = await account('owner');
    const nextOwner = await account('next-owner');
    await member(owner, 'owner');
    const entry = record('membership.ownership_transferred', null, {
      previousOwnerId: owner,
      newOwnerId: nextOwner,
    });
    const changes = [
      { userAccountId: owner, role: 'admin' as const },
      { userAccountId: nextOwner, role: 'owner' as const },
    ];
    const beforePreview = await snapshot();
    await expect(
      replay(entry, changes, false, {
        previousOwnerId: owner,
        newOwnerId: nextOwner,
      }),
    ).resolves.toEqual({ outcome: 'would_apply' });
    expect(await snapshot()).toEqual(beforePreview);
    await expect(
      replay(entry, changes, true, {
        previousOwnerId: owner,
        newOwnerId: nextOwner,
      }),
    ).resolves.toEqual({ outcome: 'applied' });
    const after = await snapshot();
    expect(after.members).toContainEqual({
      user_account_id: owner,
      role: 'admin',
      status: 'active',
    });
    expect(after.members).toContainEqual({
      user_account_id: nextOwner,
      role: 'owner',
      status: 'active',
    });
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]?.action).toBe('membership.owner_transferred');
    expect(after.audits[0]?.detail).toMatchObject({
      securityJournalEntryId: entry.id,
      securityJournalRecordedAt: entry.recordedAt,
    });
    expect(
      after.journal.filter(
        (row) => row.act === 'membership.ownership_transferred',
      ),
    ).toHaveLength(2);
  });

  it.each([
    ['active member', 'admin', 'active'],
    ['disabled membership', 'member', 'disabled'],
  ] as const)('transfers ownership from a %s', async (_name, role, status) => {
    const owner = await account('owner');
    const nextOwner = await account('next-owner');
    await member(owner, 'owner');
    await member(nextOwner, role, status);
    const entry = record('membership.ownership_transferred', null, {
      previousOwnerId: owner,
      newOwnerId: nextOwner,
    });
    await expect(
      replay(
        entry,
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: nextOwner, role: 'owner' },
        ],
        true,
        { previousOwnerId: owner, newOwnerId: nextOwner },
      ),
    ).resolves.toEqual({ outcome: 'applied' });
    expect((await snapshot()).members).toContainEqual({
      user_account_id: nextOwner,
      role: 'owner',
      status: 'active',
    });
  });

  it('refuses an unavailable new owner without a marker or membership writes', async () => {
    const owner = await account('owner');
    const inactive = await account('inactive', 'disabled');
    await member(owner, 'owner');
    const entry = record('membership.ownership_transferred', null, {
      previousOwnerId: owner,
      newOwnerId: inactive,
    });
    await expect(
      replay(
        entry,
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: inactive, role: 'owner' },
        ],
        true,
        { previousOwnerId: owner, newOwnerId: inactive },
      ),
    ).resolves.toMatchObject({
      outcome: 'unresolved',
      reason: 'new_owner_unavailable',
    });
    expect(await snapshot()).toMatchObject({
      audits: [],
      journal: [],
      members: [{ user_account_id: owner, role: 'owner', status: 'active' }],
    });
  });

  it('refuses an absent new owner without changing the previous owner', async () => {
    const owner = await account('owner');
    const absent = `usr_${ulid()}`;
    await member(owner, 'owner');
    const entry = record('membership.ownership_transferred', null, {
      previousOwnerId: owner,
      newOwnerId: absent,
    });
    await expect(
      replay(
        entry,
        [
          { userAccountId: owner, role: 'admin' },
          { userAccountId: absent, role: 'owner' },
        ],
        true,
        { previousOwnerId: owner, newOwnerId: absent },
      ),
    ).resolves.toMatchObject({
      outcome: 'unresolved',
      reason: 'new_owner_unavailable',
    });
    expect(await snapshot()).toMatchObject({
      members: [{ user_account_id: owner, role: 'owner', status: 'active' }],
      audits: [],
      journal: [],
    });
  });

  it('does not preview another membership demotion as safe when the owner transfer fails', async () => {
    const owner = await account('owner');
    const inactive = await account('inactive', 'disabled');
    await member(owner, 'owner');
    const transfer = record('membership.ownership_transferred', null, {
      previousOwnerId: owner,
      newOwnerId: inactive,
    });
    const demotion = {
      ...record('membership.role_demoted', owner, {
        fromRole: 'owner',
        toRole: 'member',
      }),
      recordedAt: '2026-12-20T09:00:00.123457Z',
    };
    const output: string[] = [];
    await expect(runChain([transfer, demotion], output, false)).rejects.toThrow(
      'security journal reapply has 2 unresolved entry or entries',
    );
    const demotionResult = output
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find(
        (line) =>
          line['entry_id'] === demotion.id && line['outcome'] !== undefined,
      );
    expect(demotionResult).toMatchObject({
      outcome: 'unresolved',
      reason: 'last_owner',
    });
  });

  it('replays A to B then B to C in one pass and changes nothing on the second run', async () => {
    const a = await account('owner-a');
    const b = await account('owner-b');
    const c = await account('owner-c');
    await member(a, 'owner');
    await member(b, 'owner');
    await member(c, 'member');
    await expectChainFinal(a, b, c, transferPair(a, b, c));
    expect((await snapshot()).members).toHaveLength(3);
  });

  it('does not journal a full transfer when the previous-owner side was superseded', async () => {
    const previousOwner = await account('owner-a');
    const newOwner = await account('owner-b');
    await member(previousOwner, 'owner');
    await member(newOwner, 'member');
    const transfer = record('membership.ownership_transferred', null, {
      previousOwnerId: previousOwner,
      newOwnerId: newOwner,
    });

    await expect(
      replay(transfer, [{ userAccountId: newOwner, role: 'owner' }], true, {
        previousOwnerId: previousOwner,
        newOwnerId: newOwner,
      }),
    ).resolves.toEqual({ outcome: 'applied' });

    const after = await snapshot();
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]?.action).toBe('membership.owner_transferred');
    expect(after.journal).toHaveLength(1);
    expect(after.journal[0]?.act).toBe('membership.ownership_transferred');
    expect(after.members).toContainEqual({
      user_account_id: previousOwner,
      role: 'owner',
      status: 'active',
    });
    expect(after.members).toContainEqual({
      user_account_id: newOwner,
      role: 'owner',
      status: 'active',
    });
  });

  it('previews a demotion as possible when another entry in the run attaches an owner', async () => {
    const a = await account('owner-a');
    const b = await account('owner-b');
    const c = await account('owner-c');
    await member(a, 'owner');
    await member(b, 'member');
    await member(c, 'member');
    const [first, second] = transferPair(a, b, c);
    const before = await snapshot();
    const lines: string[] = [];
    await expect(runChain([first, second], lines, false)).resolves.toEqual({
      unresolved: 0,
    });
    expect(await snapshot()).toEqual(before);
    const summary = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line['event'] === 'security_journal_reapply');
    expect(summary).toMatchObject({
      mode: 'preview',
      would_apply: 2,
      unresolved: 0,
    });
  });

  it('keeps B demoted when the later transfer was already held before a second run', async () => {
    const a = await account('owner-a');
    const b = await account('owner-b');
    const c = await account('owner-c');
    await member(a, 'owner');
    await member(b, 'admin');
    await member(c, 'owner');
    const first = record('membership.ownership_transferred', null, {
      previousOwnerId: a,
      newOwnerId: b,
    });
    const second = {
      ...record('membership.ownership_transferred', null, {
        previousOwnerId: b,
        newOwnerId: c,
      }),
      recordedAt: '2026-12-20T09:00:00.123457Z',
    };
    await pool.query(
      `INSERT INTO security_journal
         (id, act, organization_id, recorded_at, state, shipped_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, clock_timestamp())`,
      [
        second.id,
        second.entry.act,
        ORGANIZATION_ID,
        second.recordedAt,
        JSON.stringify(second.entry.state),
      ],
    );

    await expectChainFinal(a, b, c, [first, second]);
    expect((await snapshot()).members).toHaveLength(3);
  });
});
