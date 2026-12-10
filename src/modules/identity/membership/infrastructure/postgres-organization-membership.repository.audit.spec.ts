import { prismaFromQueryFake } from '@/modules/persistence/testing/query-fake-client';
import {
  FakePostgres,
  callerOwnerRow,
  membershipAuditWrites,
  membershipRow,
  mutationContext,
  mutationInput,
  organizationRow,
  targetMemberRow,
} from '../../../../../test/support/identity/postgres-organization-membership.repository.spec-support';
import { PostgresOrganizationMembershipRepository } from './postgres-organization-membership.repository';

describe('PostgresOrganizationMembershipRepository audit trail', () => {
  /** A refusal is written in a transaction of its own, after the mutation's rolled back. */
  function auditWrites(client: FakePostgres) {
    return membershipAuditWrites(
      client.transactionQueries.filter(({ transaction }) => transaction > 1),
    );
  }

  it('records a refusal outside the transaction that rolled back', async () => {
    const client = new FakePostgres();
    client.result = [];
    client.transactionRows = [
      [organizationRow],
      [
        { ...callerOwnerRow, role: 'admin' },
        { ...targetMemberRow, role: 'owner' },
      ],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({
        ...mutationInput(),
        role: 'member',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Not in the transaction: that transaction rolled back, and the record
    // written inside it would have gone with it.
    expect(
      membershipAuditWrites(
        client.transactionQueries.filter(
          ({ transaction }) => transaction === 1,
        ),
      ),
    ).toHaveLength(0);

    const [write] = auditWrites(client);
    expect(write?.values).toEqual([
      expect.stringMatching(/^oae_[0-9A-HJKMNP-TV-Z]{26}$/),
      'org_acme',
      membershipRow.user_account_id,
      'authenticated_user',
      'membership.role_changed',
      'denied',
      'membership',
      'usr_bob',
      'bob',
      JSON.stringify({
        fromRole: 'owner',
        requestedRole: 'member',
        denial: 'insufficient_authority',
      }),
      'req_01J00000000000000000000000',
      mutationContext.receivedAt,
    ]);
  });

  it('records the zero-owner conflict as a refusal against a real target', async () => {
    const client = new FakePostgres();
    client.result = [];
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, { ...targetMemberRow, role: 'owner' }],
      [{ owner_count: 1 }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({
        ...mutationInput(),
        role: 'member',
      }),
    ).rejects.toMatchObject({ code: 'ORGANIZATION_OWNER_REQUIRED' });

    const [write] = auditWrites(client);
    expect(write?.values[5]).toBe('denied');
    expect(write?.values[9]).toContain('owner_required');
  });

  it('records nothing when the caller does not belong to the organization', async () => {
    const client = new FakePostgres();
    client.result = [];
    client.transactionRows = [[organizationRow], [targetMemberRow]];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).disable(mutationInput()),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(auditWrites(client)).toHaveLength(0);
  });

  it('records nothing when the target is unknown', async () => {
    const client = new FakePostgres();
    client.result = [];
    client.transactionRows = [[organizationRow], [callerOwnerRow]];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).disable(mutationInput('nobody')),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(auditWrites(client)).toHaveLength(0);
  });

  it('records nothing when a repeat asks for the role the target already holds', async () => {
    const client = new FakePostgres();
    client.result = [];
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, { ...targetMemberRow, role: 'admin' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({
        ...mutationInput(),
        role: 'admin',
      }),
    ).resolves.toMatchObject({ role: 'admin' });

    expect(auditWrites(client)).toHaveLength(0);
    expect(membershipAuditWrites(client.transactionQueries)).toHaveLength(0);
  });

  it('records nothing when a repeat finds the membership already disabled', async () => {
    const client = new FakePostgres();
    client.result = [];
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, { ...targetMemberRow, membership_status: 'disabled' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).disable(mutationInput()),
    ).resolves.toMatchObject({ status: 'disabled' });

    expect(auditWrites(client)).toHaveLength(0);
    expect(membershipAuditWrites(client.transactionQueries)).toHaveLength(0);
  });

  it('still returns the refusal when the refusal cannot be recorded', async () => {
    const client = new FakePostgres();
    client.failDirectQuery = true;
    client.transactionRows = [
      [organizationRow],
      [
        { ...callerOwnerRow, role: 'admin' },
        { ...targetMemberRow, role: 'owner' },
      ],
    ];

    // An audit outage must not become an authorization outage.
    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).changeRole({
        ...mutationInput(),
        role: 'member',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
