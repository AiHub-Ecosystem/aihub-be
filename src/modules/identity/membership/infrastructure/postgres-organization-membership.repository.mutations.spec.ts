import { prismaFromQueryFake } from '@/modules/persistence/testing/query-fake-client';
import {
  FakePostgres,
  callerOwnerRow,
  membershipAuditWrites,
  membershipRow,
  mutationInput,
  organizationRow,
  targetAdminResultRow,
  targetMemberRow,
} from '../../../../../test/support/identity/postgres-organization-membership.repository.spec-support';
import { securityJournalWrites } from '../../../../../test/support/security-journal';
import { PostgresOrganizationMembershipRepository } from './postgres-organization-membership.repository';

describe('PostgresOrganizationMembershipRepository', () => {
  it('changes a member role inside the organization-first transaction', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [targetAdminResultRow],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({
        ...mutationInput(),
        role: 'admin',
      }),
    ).resolves.toEqual({
      organizationId: 'org_acme',
      username: 'bob',
      role: 'admin',
      status: 'active',
    });

    expect(
      client.transactionQueries.slice(0, 2).map(({ values }) => values),
    ).toEqual([
      ['org_acme'],
      ['org_acme', membershipRow.user_account_id, 'bob'],
    ]);
    expect(client.transactionQueries[2]?.values).toEqual([
      'admin',
      'org_acme',
      'usr_bob',
    ]);
    // The audit event shares the mutation's transaction, so a failure to
    // record it takes the role change down with it.
    expect(membershipAuditWrites(client.transactionQueries)).toHaveLength(1);
    expect(securityJournalWrites(client)).toEqual([
      expect.objectContaining({
        act: 'membership.role_promoted',
        organizationId: 'org_acme',
        userAccountId: 'usr_bob',
        state: { fromRole: 'member', toRole: 'admin' },
      }),
    ]);
  });

  it('rejects demoting the last active owner with a conflict', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, { ...targetMemberRow, role: 'owner' }],
      [{ owner_count: '1' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({
        ...mutationInput(),
        role: 'member',
      }),
    ).rejects.toMatchObject({ code: 'ORGANIZATION_OWNER_REQUIRED' });
  });

  // A member holds no authority on the route, so an unknown target gets the
  // route's denial rather than not-found, which would confirm it (ADR-0048).
  it('refuses a member naming an unknown target with the route denial', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [{ ...callerOwnerRow, role: 'member' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({
        ...mutationInput('missing'),
        role: 'admin',
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization membership role change is forbidden',
    });
  });

  it('surfaces the disabled member’s active API keys in the same transaction', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [{ role: 'member', membership_status: 'disabled' }],
      [],
      [],
      [
        { id: 'key_1', name: 'CI key', key_prefix: 'ak_live_01' },
        { id: 'key_2', name: 'Batch key', key_prefix: 'ak_live_02' },
      ],
    ];

    const result = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    ).disable(mutationInput());

    expect(result.handledApiKeys).toEqual([
      { id: 'key_1', name: 'CI key', keyPrefix: 'ak_live_01' },
      { id: 'key_2', name: 'Batch key', keyPrefix: 'ak_live_02' },
    ]);
    expect(client.transactionQueries[5]?.values).toEqual([
      'org_acme',
      targetMemberRow.user_account_id,
      targetMemberRow.user_account_id,
    ]);
    expect(securityJournalWrites(client)).toEqual([
      expect.objectContaining({
        act: 'membership.removed',
        organizationId: 'org_acme',
        userAccountId: 'usr_bob',
        state: { role: 'member' },
      }),
    ]);
  });

  it('fails the disable when a handled key row cannot be read', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [{ role: 'member', membership_status: 'disabled' }],
      [],
      [],
      [{ id: 'key_1', name: 'CI key' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).disable(mutationInput()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('surfaces the demoted member’s active API keys in the same transaction', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, { ...targetMemberRow, role: 'admin' }],
      [{ role: 'member', membership_status: 'active' }],
      [],
      [],
      [{ id: 'key_1', name: 'CI key', key_prefix: 'ak_live_01' }],
    ];

    const result = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    ).changeRole({
      ...mutationInput(),
      role: 'member',
    });

    expect(result.handledApiKeys).toEqual([
      { id: 'key_1', name: 'CI key', keyPrefix: 'ak_live_01' },
    ]);
    expect(securityJournalWrites(client)).toEqual([
      expect.objectContaining({
        act: 'membership.role_demoted',
        organizationId: 'org_acme',
        userAccountId: 'usr_bob',
        state: { fromRole: 'admin', toRole: 'member' },
      }),
    ]);
  });

  it('returns an already-disabled target without reactivating or deleting it', async () => {
    const client = new FakePostgres();
    const disabled = { ...targetMemberRow, membership_status: 'disabled' };
    client.transactionRows = [[organizationRow], [callerOwnerRow, disabled]];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).disable(mutationInput()),
    ).resolves.toEqual({
      organizationId: 'org_acme',
      username: 'bob',
      role: 'member',
      status: 'disabled',
    });
    expect(client.transactionQueries).toHaveLength(2);
  });

  it('transfers ownership atomically and returns the promoted target', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [
        {
          ...targetMemberRow,
          role: 'owner',
        },
      ],
      // What the demote statement actually returns now that it has a RETURNING
      // clause. The fake used to answer with an empty object here, which a
      // statement with no RETURNING could never have produced.
      [{ role: 'admin' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).transfer(mutationInput()),
    ).resolves.toEqual({
      organizationId: 'org_acme',
      username: 'bob',
      role: 'owner',
      status: 'active',
    });
    expect(
      client.transactionQueries.slice(0, 2).map(({ values }) => values),
    ).toEqual([
      ['org_acme'],
      ['org_acme', membershipRow.user_account_id, 'bob'],
    ]);
    expect(client.transactionQueries[2]?.values).toEqual([
      'org_acme',
      'usr_bob',
    ]);
    expect(client.transactionQueries[3]?.values).toEqual([
      'org_acme',
      membershipRow.user_account_id,
    ]);
    expect(membershipAuditWrites(client.transactionQueries)).toHaveLength(1);
    expect(securityJournalWrites(client)).toEqual([
      expect.objectContaining({
        act: 'membership.ownership_transferred',
        organizationId: 'org_acme',
        userAccountId: null,
        state: {
          previousOwnerId: membershipRow.user_account_id,
          newOwnerId: 'usr_bob',
        },
      }),
    ]);
  });

  it('fails a role change when the journal insert fails', async () => {
    const client = new FakePostgres();
    client.failSecurityJournal = true;
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [targetAdminResultRow],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({ ...mutationInput(), role: 'admin' }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('fails a membership removal when the journal insert fails', async () => {
    const client = new FakePostgres();
    client.failSecurityJournal = true;
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [{ role: 'member', membership_status: 'disabled' }],
      [],
      [],
      [],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).disable(mutationInput()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('fails an ownership transfer when the journal insert fails', async () => {
    const client = new FakePostgres();
    client.failSecurityJournal = true;
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [{ ...targetMemberRow, role: 'owner' }],
      [{ role: 'admin' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).transfer(mutationInput()),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
