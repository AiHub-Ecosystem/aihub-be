import { AppError } from '@/common/errors/app-error';
import type { RequestContext } from '@/common/request-context/request-context';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type {
  PostgresIdentityQueryClient,
  PostgresIdentityTransactionalClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { prismaFromQueryFake } from '@/modules/persistence/testing/query-fake-client';
import { PostgresOrganizationMembershipRepository } from './postgres-organization-membership.repository';

const membershipRow = {
  organization_id: 'org_acme',
  user_account_id: 'usr_01J00000000000000000000000',
  organization_status: 'active',
  role: 'owner',
  membership_status: 'active',
};

const rosterRows = [
  {
    organization_id: 'org_acme',
    organization_name: 'Acme',
    organization_status: 'active',
    organization_entitlements: ['writing'],
    identity_config_status: 'active',
    caller_role: 'owner',
    member_count: 2,
    member_username: 'alice',
    member_role: 'owner',
  },
  {
    organization_id: 'org_acme',
    organization_name: 'Acme',
    organization_status: 'active',
    organization_entitlements: ['writing'],
    identity_config_status: 'active',
    caller_role: 'owner',
    member_count: 2,
    member_username: 'bob',
    member_role: 'member',
  },
  {
    organization_id: 'org_suspended',
    organization_name: 'Suspended',
    organization_status: 'suspended',
    organization_entitlements: ['writing', 'speaking'],
    identity_config_status: 'disabled',
    caller_role: 'member',
    member_count: 1,
    member_username: 'alice',
    member_role: 'member',
  },
];

const context = createRequestContext({
  requestId: 'req_01J00000000000000000000000',
  receivedAt: new Date('2026-09-21T00:00:00.000Z'),
  deadlineMs: 5_000,
  userId: membershipRow.user_account_id,
  scopes: [],
});

const mutationContext = createRequestContext({
  requestId: 'req_01J00000000000000000000000',
  receivedAt: new Date('2026-09-21T00:00:00.000Z'),
  deadlineMs: 5_000,
  userId: membershipRow.user_account_id,
  organizationId: 'org_acme',
  scopes: [],
});

class FakePostgres implements PostgresIdentityQueryClient {
  queries: Array<{ values: readonly unknown[] }> = [];
  result: readonly unknown[] = [membershipRow];
  shouldFail = false;
  /** Fails only a transaction after the first, which is where a denial is recorded. */
  failDirectQuery = false;
  transactionRows: readonly (readonly unknown[])[] = [];
  /** Every statement of every transaction, with the transaction it ran in (1 is the mutation). */
  transactionQueries: Array<{
    values: readonly unknown[];
    transaction: number;
  }> = [];
  private transactionCount = 0;

  query(
    _text: string,
    values: readonly unknown[],
  ): Promise<readonly unknown[]> {
    this.queries.push({ values });
    if (this.shouldFail || this.failDirectQuery) {
      return Promise.reject(new Error('database unavailable'));
    }
    return Promise.resolve(this.result);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  transaction<T>(
    callback: Parameters<PostgresIdentityTransactionalClient['transaction']>[0],
  ): Promise<T> {
    let index = 0;
    this.transactionCount += 1;
    const transaction = this.transactionCount;
    return callback({
      query: async (text, values) => {
        if (this.shouldFail || (this.failDirectQuery && transaction > 1)) {
          throw new Error('database unavailable');
        }
        // The Organization seam declares the tenant before repository reads.
        if (text.includes('set_config')) return [];
        this.transactionQueries.push({ values, transaction });
        const rows = this.transactionRows[index] ?? [];
        index += 1;
        return rows;
      },
    }) as Promise<T>;
  }
}

function membershipAuditWrites(
  calls: readonly { readonly values: readonly unknown[] }[],
) {
  return calls.filter(({ values }) =>
    [
      'membership.role_changed',
      'membership.disabled',
      'membership.owner_transferred',
    ].includes(String(values[4])),
  );
}

const organizationRow = { id: 'org_acme', status: 'active' };
const callerOwnerRow = {
  organization_id: 'org_acme',
  user_account_id: membershipRow.user_account_id,
  username: 'alice',
  role: 'owner',
  membership_status: 'active',
};
const targetMemberRow = {
  organization_id: 'org_acme',
  user_account_id: 'usr_bob',
  username: 'bob',
  role: 'member',
  membership_status: 'active',
};
const targetAdminResultRow = {
  organization_id: 'org_acme',
  user_account_id: 'usr_bob',
  username: 'bob',
  role: 'admin',
  membership_status: 'active',
};

function mutationInput(username = 'bob') {
  return {
    context: mutationContext,
    userId: membershipRow.user_account_id,
    organizationId: 'org_acme',
    username,
  } as const;
}

function contextForOrganization(organizationId: string): RequestContext {
  return createRequestContext({
    requestId: 'req_01J00000000000000000000000',
    receivedAt: new Date('2026-09-21T00:00:00.000Z'),
    deadlineMs: 5_000,
    userId: membershipRow.user_account_id,
    organizationId,
    scopes: [],
  });
}

interface RequiredOrganizationContextEntryPoint {
  readonly name: string;
  readonly invoke: (
    repository: PostgresOrganizationMembershipRepository,
    requestContext: RequestContext,
  ) => Promise<unknown>;
}

const requiredOrganizationContextEntryPoints: readonly RequiredOrganizationContextEntryPoint[] =
  [
    {
      name: 'changeRole',
      invoke: (repository, requestContext) =>
        repository.changeRole({
          ...mutationInput(),
          context: requestContext,
          role: 'admin',
        }),
    },
    {
      name: 'disable',
      invoke: (repository, requestContext) =>
        repository.disable({ ...mutationInput(), context: requestContext }),
    },
    {
      name: 'transfer',
      invoke: (repository, requestContext) =>
        repository.transfer({ ...mutationInput(), context: requestContext }),
    },
    {
      name: 'listOrganizationMembers',
      invoke: (repository, requestContext) =>
        repository.listOrganizationMembers({
          context: requestContext,
          userId: membershipRow.user_account_id,
          organizationId: 'org_acme',
          status: 'active',
          limit: 10,
        }),
    },
  ];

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
      'org_acme',
      'usr_bob',
      'admin',
    ]);
    // The audit event shares the mutation's transaction, so a failure to
    // record it takes the role change down with it.
    expect(membershipAuditWrites(client.transactionQueries)).toHaveLength(1);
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
    expect(client.transactionQueries[4]?.values).toEqual([
      'org_acme',
      targetMemberRow.user_account_id,
    ]);
  });

  it('fails the disable when a handled key row cannot be read', async () => {
    const client = new FakePostgres();
    client.transactionRows = [
      [organizationRow],
      [callerOwnerRow, targetMemberRow],
      [{ role: 'member', membership_status: 'disabled' }],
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
  });
});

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
