import type {
  ListOrganizationMembersInput,
  OrganizationMembershipListPort,
  OrganizationMembershipListResult,
} from '@/modules/identity/membership/application/organization-membership-list.port';
import type {
  ChangeOrganizationMemberRoleInput,
  ListRosterInput,
  OrganizationMembershipMutationInput,
  OrganizationMembershipMutationResult,
  OrganizationMembershipPort,
  OrganizationMembershipResolution,
  OrganizationRosterPage,
  ResolveMembershipInput,
} from '@/modules/identity/membership/application/organization-membership.port';
import type { IdentityRepositoryClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { PostgresOrganizationMembershipMutationRepository } from './postgres-organization-membership-mutation.repository';
import { PostgresOrganizationMembershipReadRepository } from './postgres-organization-membership-read.repository';

export {
  RESOLVE_MEMBERSHIP_SQL,
  LIST_ROSTER_SQL,
  LIST_ORGANIZATION_MEMBERS_SQL,
  admittedRoles,
} from './postgres-organization-membership-read.repository';

export class PostgresOrganizationMembershipRepository
  implements OrganizationMembershipPort, OrganizationMembershipListPort
{
  private readonly reads: PostgresOrganizationMembershipReadRepository;
  private readonly mutations: PostgresOrganizationMembershipMutationRepository;

  constructor(private readonly client: IdentityRepositoryClient) {
    this.reads = new PostgresOrganizationMembershipReadRepository(client);
    this.mutations = new PostgresOrganizationMembershipMutationRepository(
      client,
    );
  }

  async resolveMembership(
    input: ResolveMembershipInput,
  ): Promise<OrganizationMembershipResolution> {
    return this.reads.resolveMembership(input);
  }

  async listRoster(input: ListRosterInput): Promise<OrganizationRosterPage> {
    return this.reads.listRoster(input);
  }

  async listOrganizationMembers(
    input: ListOrganizationMembersInput,
  ): Promise<OrganizationMembershipListResult> {
    return this.reads.listOrganizationMembers(input);
  }

  async changeRole(
    input: ChangeOrganizationMemberRoleInput,
  ): Promise<OrganizationMembershipMutationResult> {
    return this.mutations.changeRole(input);
  }

  async disable(
    input: OrganizationMembershipMutationInput,
  ): Promise<OrganizationMembershipMutationResult> {
    return this.mutations.disable(input);
  }

  async transfer(
    input: OrganizationMembershipMutationInput,
  ): Promise<OrganizationMembershipMutationResult> {
    return this.mutations.transfer(input);
  }

  async onModuleDestroy(): Promise<void> {
    if ('close' in this.client) {
      const close: unknown = Reflect.get(this.client, 'close');
      if (typeof close === 'function') {
        await Reflect.apply(close, this.client, []);
      }
    }
  }
}
