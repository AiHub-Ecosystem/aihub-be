import type { RequestContext } from '@/common/request-context/request-context';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { PostgresOrganizationMembershipRepository } from '@/modules/identity/membership/infrastructure/postgres-organization-membership.repository';
import type { PostgresIdentityQueryClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import type {
  PostgresRawParameter,
  PostgresRawRow,
} from '@/modules/persistence/persistence.module';

export const membershipRow = {
  organization_id: 'org_acme',
  user_account_id: 'usr_01J00000000000000000000000',
  organization_status: 'active',
  role: 'owner',
  membership_status: 'active',
};

export const rosterRows = [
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

export const context = createRequestContext({
  requestId: 'req_01J00000000000000000000000',
  receivedAt: new Date('2026-09-21T00:00:00.000Z'),
  deadlineMs: 5_000,
  userId: membershipRow.user_account_id,
  scopes: [],
});

export const mutationContext = createRequestContext({
  requestId: 'req_01J00000000000000000000000',
  receivedAt: new Date('2026-09-21T00:00:00.000Z'),
  deadlineMs: 5_000,
  userId: membershipRow.user_account_id,
  organizationId: 'org_acme',
  scopes: [],
});

export class FakePostgres implements PostgresIdentityQueryClient {
  queries: Array<{ values: readonly PostgresRawParameter[] }> = [];
  result: readonly PostgresRawRow[] = [membershipRow];
  shouldFail = false;
  /** Fails only a transaction after the first, which is where a denial is recorded. */
  failDirectQuery = false;
  /** Fails only the Security journal insert, leaving the act's other writes intact. */
  failSecurityJournal = false;
  transactionRows: readonly (readonly PostgresRawRow[])[] = [];
  /** Every statement of every transaction, with the transaction it ran in (1 is the mutation). */
  transactionQueries: Array<{
    values: readonly PostgresRawParameter[];
    transaction: number;
  }> = [];
  private transactionCount = 0;

  query(
    _text: string,
    values: readonly PostgresRawParameter[],
  ): Promise<readonly PostgresRawRow[]> {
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
    callback: (client: PostgresIdentityQueryClient) => Promise<T>,
  ): Promise<T> {
    let index = 0;
    this.transactionCount += 1;
    const transaction = this.transactionCount;
    return callback({
      query: async (text, values) => {
        if (
          this.shouldFail ||
          (this.failDirectQuery && transaction > 1) ||
          (this.failSecurityJournal &&
            typeof values[0] === 'string' &&
            values[0].startsWith('sj_'))
        ) {
          throw new Error('database unavailable');
        }
        // The Organization seam declares the tenant before repository reads.
        if (text.includes('set_config')) return [];
        this.transactionQueries.push({ values, transaction });
        const rows = this.transactionRows[index] ?? [];
        index += 1;
        return rows;
      },
    });
  }
}

export function membershipAuditWrites(
  calls: readonly { readonly values: readonly PostgresRawParameter[] }[],
) {
  return calls.filter(({ values }) => {
    const action = values[4];
    return (
      typeof action === 'string' &&
      [
        'membership.role_changed',
        'membership.disabled',
        'membership.owner_transferred',
      ].includes(action)
    );
  });
}

export const organizationRow = { id: 'org_acme', status: 'active' };
export const callerOwnerRow = {
  organization_id: 'org_acme',
  user_account_id: membershipRow.user_account_id,
  username: 'alice',
  role: 'owner',
  membership_status: 'active',
};
export const targetMemberRow = {
  organization_id: 'org_acme',
  user_account_id: 'usr_bob',
  username: 'bob',
  role: 'member',
  membership_status: 'active',
};
export const targetAdminResultRow = {
  organization_id: 'org_acme',
  user_account_id: 'usr_bob',
  username: 'bob',
  role: 'admin',
  membership_status: 'active',
};

export function mutationInput(username = 'bob') {
  return {
    context: mutationContext,
    userId: membershipRow.user_account_id,
    organizationId: 'org_acme',
    username,
  } as const;
}

export function contextForOrganization(organizationId: string): RequestContext {
  return createRequestContext({
    requestId: 'req_01J00000000000000000000000',
    receivedAt: new Date('2026-09-21T00:00:00.000Z'),
    deadlineMs: 5_000,
    userId: membershipRow.user_account_id,
    organizationId,
    scopes: [],
  });
}

export interface RequiredOrganizationContextEntryPoint {
  readonly name: string;
  readonly invoke: (
    repository: PostgresOrganizationMembershipRepository,
    requestContext: RequestContext,
  ) => Promise<unknown>;
}

export const requiredOrganizationContextEntryPoints: readonly RequiredOrganizationContextEntryPoint[] =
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
