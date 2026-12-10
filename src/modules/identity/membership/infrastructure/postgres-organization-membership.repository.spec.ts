import { AppError } from '@/common/errors/app-error';
import { prismaFromQueryFake } from '@/modules/persistence/testing/query-fake-client';
import {
  FakePostgres,
  context,
  contextForOrganization,
  membershipRow,
  requiredOrganizationContextEntryPoints,
  rosterRows,
} from '../../../../../test/support/identity/postgres-organization-membership.repository.spec-support';
import { PostgresOrganizationMembershipRepository } from './postgres-organization-membership.repository';

describe('PostgresOrganizationMembershipRepository', () => {
  it.each(requiredOrganizationContextEntryPoints)(
    '$name requires its Organization context',
    async ({ invoke }) => {
      for (const requestContext of [
        context,
        contextForOrganization('org_other'),
      ]) {
        const client = new FakePostgres();
        const repository = new PostgresOrganizationMembershipRepository(
          prismaFromQueryFake(client),
        );

        await expect(invoke(repository, requestContext)).rejects.toMatchObject({
          message: 'Identity organization membership input is invalid',
        });
        expect(client.queries).toHaveLength(0);
        expect(client.transactionQueries).toHaveLength(0);
      }
    },
  );

  it('allows a missing Organization context but refuses a different one when resolving membership', async () => {
    const client = new FakePostgres();

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).resolveMembership({
        context: contextForOrganization('org_other'),
        userId: membershipRow.user_account_id,
        organizationId: 'org_acme',
      }),
    ).rejects.toMatchObject({
      message: 'Identity organization membership input is invalid',
    });
    expect(client.queries).toHaveLength(0);
    expect(client.transactionQueries).toHaveLength(0);
  });

  it('resolves an active membership with organization status', async () => {
    const client = new FakePostgres();
    // Membership reads run inside the Organization seam's transaction.
    client.transactionRows = [[membershipRow]];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).resolveMembership({
        context,
        userId: membershipRow.user_account_id,
        organizationId: membershipRow.organization_id,
      }),
    ).resolves.toEqual({
      kind: 'active',
      membership: {
        organizationId: 'org_acme',
        userId: 'usr_01J00000000000000000000000',
        organizationStatus: 'active',
        role: 'owner',
        status: 'active',
      },
    });

    expect(client.transactionQueries[0]?.values).toEqual([
      membershipRow.user_account_id,
      membershipRow.organization_id,
    ]);
  });

  it('distinguishes a disabled membership internally', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [{ ...membershipRow, membership_status: 'disabled' }],
    ];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).resolveMembership({
        context,
        userId: membershipRow.user_account_id,
        organizationId: membershipRow.organization_id,
      }),
    ).resolves.toMatchObject({ kind: 'disabled' });
  });

  it('returns missing when no durable membership exists', async () => {
    const client = new FakePostgres();
    client.result = [];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).resolveMembership({
        context,
        userId: membershipRow.user_account_id,
        organizationId: 'org_missing',
      }),
    ).resolves.toEqual({ kind: 'missing' });
  });

  it('maps the roster projection in one query', async () => {
    const client = new FakePostgres();
    client.result = rosterRows;

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).listRoster({
        context,
        userId: membershipRow.user_account_id,
        limit: 100,
      }),
    ).resolves.toEqual({
      organizations: [
        {
          organizationId: 'org_acme',
          name: 'Acme',
          status: 'active',
          entitlements: ['writing'],
          identityConfigured: true,
          membershipRole: 'owner',
          memberCount: 2,
          members: [
            { username: 'alice', role: 'owner' },
            { username: 'bob', role: 'member' },
          ],
        },
        {
          organizationId: 'org_suspended',
          name: 'Suspended',
          status: 'suspended',
          entitlements: ['writing', 'speaking'],
          identityConfigured: false,
          membershipRole: 'member',
          memberCount: 1,
          members: [{ username: 'alice', role: 'member' }],
        },
      ],
    });

    expect(client.queries[0]?.values).toEqual([
      membershipRow.user_account_id,
      null,
      101,
      100,
    ]);
    expect(client.queries).toHaveLength(1);
  });

  it('treats a missing identity configuration as not configured', async () => {
    const client = new FakePostgres();
    client.result = [{ ...rosterRows[0], identity_config_status: null }];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).listRoster({
        context,
        userId: membershipRow.user_account_id,
        limit: 100,
      }),
    ).resolves.toMatchObject({
      organizations: [{ identityConfigured: false }],
    });
  });

  it('fails the full roster projection for an unknown identity config status', async () => {
    const client = new FakePostgres();
    client.result = [{ ...rosterRows[0], identity_config_status: 'pending' }];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).listRoster({
        context,
        userId: membershipRow.user_account_id,
        limit: 100,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('returns an empty roster when the caller has no active membership', async () => {
    const client = new FakePostgres();
    client.result = [];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).listRoster({
        context,
        userId: membershipRow.user_account_id,
        limit: 100,
      }),
    ).resolves.toEqual({ organizations: [] });
  });

  it('drops the extra Organization and names the last kept one as next', async () => {
    const client = new FakePostgres();
    client.result = rosterRows;

    const page = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    ).listRoster({
      context,
      userId: membershipRow.user_account_id,
      limit: 1,
      after: 'org_a',
    });

    expect(page.organizations.map((item) => item.organizationId)).toEqual([
      'org_acme',
    ]);
    expect(page.next).toBe('org_acme');
    expect(client.queries[0]?.values).toEqual([
      membershipRow.user_account_id,
      'org_a',
      2,
      100,
    ]);
  });

  it('reports no next cursor when the page is exactly full', async () => {
    const client = new FakePostgres();
    client.result = rosterRows;

    const page = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    ).listRoster({
      context,
      userId: membershipRow.user_account_id,
      limit: 2,
    });

    expect(page.organizations).toHaveLength(2);
    expect(page.next).toBeUndefined();
  });

  it('reports the total member count beside a capped member list', async () => {
    const client = new FakePostgres();
    client.result = [
      { ...rosterRows[0], member_count: 250 },
      { ...rosterRows[1], member_count: 250 },
    ];

    const page = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    ).listRoster({
      context,
      userId: membershipRow.user_account_id,
      limit: 100,
    });

    expect(page.organizations[0]?.memberCount).toBe(250);
    expect(page.organizations[0]?.members).toHaveLength(2);
  });

  it('fails the page when rows of one Organization disagree on its member count', async () => {
    const client = new FakePostgres();
    client.result = [rosterRows[0], { ...rosterRows[1], member_count: 3 }];

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).listRoster({
        context,
        userId: membershipRow.user_account_id,
        limit: 100,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it.each([0, -1, 1.5])('refuses the page limit %p', async (limit) => {
    const client = new FakePostgres();

    await expect(
      new PostgresOrganizationMembershipRepository(
        prismaFromQueryFake(client),
      ).listRoster({
        context,
        userId: membershipRow.user_account_id,
        limit,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(client.queries).toHaveLength(0);
  });

  it('fails closed on database errors and malformed projections', async () => {
    const client = new FakePostgres();
    client.shouldFail = true;

    const unavailable = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    )
      .listRoster({
        context,
        userId: membershipRow.user_account_id,
        limit: 100,
      })
      .catch((error: unknown) => error);

    expect(unavailable).toBeInstanceOf(AppError);
    expect((unavailable as AppError).code).toBe('INTERNAL_ERROR');

    client.shouldFail = false;
    client.transactionRows = [[{ ...membershipRow, role: 'superuser' }]];
    const malformed = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    )
      .resolveMembership({
        context,
        userId: membershipRow.user_account_id,
        organizationId: membershipRow.organization_id,
      })
      .catch((error: unknown) => error);

    expect(malformed).toBeInstanceOf(AppError);
    expect((malformed as AppError).code).toBe('INTERNAL_ERROR');
    expect((malformed as AppError).message).toBe('Identity data is invalid');

    client.transactionRows = [
      [{ ...membershipRow, user_account_id: 'usr_other' }],
    ];
    const mismatched = await new PostgresOrganizationMembershipRepository(
      prismaFromQueryFake(client),
    )
      .resolveMembership({
        context,
        userId: membershipRow.user_account_id,
        organizationId: membershipRow.organization_id,
      })
      .catch((error: unknown) => error);

    expect(mismatched).toBeInstanceOf(AppError);
    expect((mismatched as AppError).code).toBe('INTERNAL_ERROR');
  });
});
