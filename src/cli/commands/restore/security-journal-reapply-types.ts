import type { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';
import type { SecurityJournalEntry } from '@/modules/persistence/persistence.module';

export type SecurityJournalReapplyClient = Awaited<
  ReturnType<typeof createOperatorAuthClient>
>;

export interface SecurityJournalPayloadRecord {
  readonly database: 'aihub' | 'aihub_sandbox';
  readonly id: string;
  readonly recordedAt: string;
  readonly entry: SecurityJournalEntry;
}

export interface SecurityJournalPlanItem {
  readonly record: SecurityJournalPayloadRecord;
  readonly outcome: 'apply' | 'cancelled' | 'nothing_to_do';
  readonly reason: string;
  readonly finalRole?: OrganizationMembershipRole | null;
  readonly membershipChanges?: readonly {
    readonly userAccountId: string;
    readonly role: OrganizationMembershipRole | null;
  }[];
}

export interface PendingReplayState {
  readonly ownerOrganizations: Set<string>;
  readonly closedAccounts: Set<string>;
  readonly releasedIssuers: Set<string>;
  readonly identitySets: Set<string>;
}
