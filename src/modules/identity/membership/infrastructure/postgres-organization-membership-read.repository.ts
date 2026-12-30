import { ROSTER_MEMBERS_PER_ORGANIZATION } from '@/contracts/organization/pagination';
import type {
  ListOrganizationMembersInput,
  OrganizationMembershipListPort,
  OrganizationMembershipListResult,
} from '@/modules/identity/membership/application/organization-membership-list.port';
import type {
  ListRosterInput,
  OrganizationMembershipPort,
  OrganizationMembershipResolution,
  OrganizationRosterPage,
  ResolveMembershipInput,
} from '@/modules/identity/membership/application/organization-membership.port';
import { isOrganizationContextAllowed } from '@/modules/identity/shared/application/organization-context-policy';
import {
  identityStoreError,
  identityStoreUnavailable,
  invalidIdentityData,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  type IdentityRepositoryClient,
  identityRows,
  identityTransaction,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import {
  groupRosterRows,
  mapMembershipRecord,
  mapOrganizationMembershipListRows,
} from './postgres-organization-membership-read-mapping';
import {
  LIST_ORGANIZATION_MEMBERS_SQL,
  LIST_ROSTER_SQL,
  MEMBERSHIP_LIST_ADMISSION,
  RESOLVE_MEMBERSHIP_SQL,
  admittedRoles,
} from './postgres-organization-membership-read-sql';

export {
  admittedRoles,
  LIST_ORGANIZATION_MEMBERS_SQL,
  LIST_ROSTER_SQL,
  RESOLVE_MEMBERSHIP_SQL,
};

export class PostgresOrganizationMembershipReadRepository
  implements
    Pick<OrganizationMembershipPort, 'resolveMembership' | 'listRoster'>,
    OrganizationMembershipListPort
{
  constructor(private readonly client: IdentityRepositoryClient) {}

  async resolveMembership(
    input: ResolveMembershipInput,
  ): Promise<OrganizationMembershipResolution> {
    if (
      input.context.userId !== input.userId ||
      !isOrganizationContextAllowed(input.context, {
        kind: 'optional',
        organizationId: input.organizationId,
      }) ||
      input.userId.trim().length === 0 ||
      input.organizationId.trim().length === 0
    ) {
      throw identityStoreError(
        'Identity organization membership input is invalid',
      );
    }

    let rows: readonly unknown[];
    try {
      rows = await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) =>
          identityRows(
            transaction,
            RESOLVE_MEMBERSHIP_SQL,
            [input.userId, input.organizationId],
            {
              organization_id: 'pg/text@1',
              user_account_id: 'pg/text@1',
              username: 'pg/text@1',
              organization_status: 'pg/text@1',
              role: 'pg/text@1',
              membership_status: 'pg/text@1',
            },
          ),
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }

    const first = rows[0];
    if (first === undefined) {
      return { kind: 'missing' };
    }

    const membership = mapMembershipRecord(first);
    if (
      membership === undefined ||
      membership.userId !== input.userId ||
      membership.organizationId !== input.organizationId
    ) {
      throw invalidIdentityData();
    }

    return membership.status === 'active'
      ? { kind: 'active', membership }
      : { kind: 'disabled', membership };
  }

  async listRoster(input: ListRosterInput): Promise<OrganizationRosterPage> {
    if (
      input.context.userId !== input.userId ||
      input.userId.trim().length === 0 ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.after?.trim().length === 0
    ) {
      throw identityStoreError('Identity user id is invalid');
    }

    let rows: readonly unknown[];
    try {
      rows = await identityRows(
        this.client,
        LIST_ROSTER_SQL,
        [
          input.userId,
          input.after ?? null,
          input.limit + 1,
          ROSTER_MEMBERS_PER_ORGANIZATION,
        ],
        {
          organization_id: 'pg/text@1',
          organization_name: 'pg/text@1',
          organization_status: 'pg/text@1',
          organization_entitlements: 'pg/jsonb@1',
          identity_config_status: 'pg/text@1',
          caller_role: 'pg/text@1',
          member_username: 'pg/text@1',
          member_role: 'pg/text@1',
          member_count: 'pg/int4@1',
        },
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }

    const organizations = groupRosterRows(rows);
    if (organizations.length <= input.limit) {
      return { organizations };
    }

    const page = organizations.slice(0, input.limit);
    const last = page[page.length - 1];
    return last === undefined
      ? { organizations: page }
      : { organizations: page, next: last.organizationId };
  }

  async listOrganizationMembers(
    input: ListOrganizationMembersInput,
  ): Promise<OrganizationMembershipListResult> {
    const status: string = input.status;
    if (
      input.context.userId !== input.userId ||
      !isOrganizationContextAllowed(input.context, {
        kind: 'required',
        organizationId: input.organizationId,
      }) ||
      input.userId.trim().length === 0 ||
      input.organizationId.trim().length === 0 ||
      (status !== 'active' && status !== 'disabled') ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      (input.after !== undefined &&
        (typeof input.after !== 'string' || input.after.trim().length === 0))
    ) {
      throw identityStoreError(
        'Identity organization membership input is invalid',
      );
    }

    let rows: readonly unknown[];
    try {
      rows = await identityTransaction(
        this.client,
        input.organizationId,
        async (transaction) =>
          identityRows(
            transaction,
            LIST_ORGANIZATION_MEMBERS_SQL,
            [
              input.organizationId,
              input.userId,
              admittedRoles(MEMBERSHIP_LIST_ADMISSION.admittedRoles),
              input.status,
              input.after ?? null,
              input.limit,
            ],
            {
              authorized: 'pg/bool@1',
              member_username: 'pg/text@1',
              member_role: 'pg/text@1',
              member_status: 'pg/text@1',
            },
          ),
      );
    } catch (error) {
      throw identityStoreUnavailable(error);
    }

    return mapOrganizationMembershipListRows(rows, input.status);
  }
}
