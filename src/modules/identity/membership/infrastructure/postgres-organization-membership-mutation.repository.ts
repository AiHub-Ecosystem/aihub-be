import { isRecord } from '@/common/is-record';
import { demotesOrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.mutation-policy';
import type {
  ChangeOrganizationMemberRoleInput,
  OrganizationMembershipMutationInput,
  OrganizationMembershipMutationResult,
  OrganizationMembershipPort,
  OrganizationMembershipRole,
} from '@/modules/identity/membership/application/organization-membership.port';
import {
  invalidIdentityData,
  membershipRoleValue,
  membershipStatusValue,
} from '@/modules/identity/shared/infrastructure/identity-row';
import {
  auditStamp,
  recordOrganizationAuditEvent,
} from '@/modules/identity/shared/infrastructure/organization-audit-event.store';
import { LOCK_ORGANIZATION_FOR_MUTATION_SQL } from '@/modules/identity/shared/infrastructure/postgres/organization-mutation-sql';
import {
  type IdentityRepositoryClient,
  identityRows,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import {
  type OrganizationTransactionClient,
  type RawRowCodecs,
  recordSecurityJournalEntry,
} from '@/modules/persistence/persistence.module';
import {
  membershipDisabledAuditDraft,
  ownerTransferredAuditDraft,
  roleChangedAuditDraft,
} from './postgres-organization-membership-mutation-audit';
import {
  type MutationMembershipRow,
  mapHandledApiKeys,
  mapUpdatedMembership,
  mutationResult,
  ownerCount,
  ownerRequired,
} from './postgres-organization-membership-mutation-mapping';
import {
  CHANGE_ROLE_SQL,
  COUNT_ACTIVE_OWNERS_SQL,
  DEMOTE_TRANSFER_CALLER_SQL,
  DISABLE_MEMBERSHIP_SQL,
  MEMBER_HANDLED_API_KEYS_SQL,
  PROMOTE_TRANSFER_TARGET_SQL,
} from './postgres-organization-membership-mutation-sql';
import {
  isLastActiveOwner,
  runAuthorizedMutation,
} from './postgres-organization-membership-mutation-support';

export interface OrganizationMembershipReplayChange {
  readonly userAccountId: string;
  readonly role: OrganizationMembershipRole | null;
}

export interface OrganizationMembershipReplayInput {
  readonly organizationId: string;
  readonly actorUserAccountId: string;
  readonly entryId: string;
  readonly recordedAt: string;
  readonly changes: readonly OrganizationMembershipReplayChange[];
  readonly ownershipTransfer?: {
    readonly previousOwnerId: string;
    readonly newOwnerId: string;
  };
}

export type OrganizationMembershipReplayOutcome =
  | 'absent'
  | 'changed'
  | 'unchanged'
  | 'withdrawn'
  | 'new_owner_unavailable'
  | 'last_owner';

const REPLAY_MEMBERSHIP_SQL = `
  SELECT role, status FROM organization_members
  WHERE organization_id = $1 AND user_account_id = $2 FOR UPDATE
`;
const REPLAY_ATTACH_OWNER_SQL = `
  INSERT INTO organization_members (organization_id, user_account_id, role, status)
  VALUES ($1, $2, 'owner', 'active')
  ON CONFLICT (organization_id, user_account_id)
  DO UPDATE SET role = 'owner', status = 'active'
  WHERE organization_members.role <> 'owner' OR organization_members.status <> 'active'
  RETURNING role, status AS membership_status
`;
const OWNER_COUNT_CODECS: RawRowCodecs = { owner_count: 'pg/int4@1' };
const UPDATED_MEMBERSHIP_CODECS: RawRowCodecs = {
  role: 'pg/text@1',
  membership_status: 'pg/text@1',
};
const HANDLED_API_KEY_CODECS: RawRowCodecs = {
  id: 'pg/text@1',
  name: 'pg/text@1',
  key_prefix: 'pg/text@1',
};
const DEMOTED_OWNER_CODECS: RawRowCodecs = { role: 'pg/text@1' };

function replayMemberRow(
  organizationId: string,
  userAccountId: string,
  username: string,
  row: unknown,
): MutationMembershipRow | undefined {
  if (!isRecord(row)) return undefined;
  const role = membershipRoleValue(row, 'role');
  const status = membershipStatusValue(row, 'status');
  if (role === undefined || status === undefined) return undefined;
  return { organizationId, userId: userAccountId, username, role, status };
}

export async function replayOrganizationMembershipInTransaction(
  transaction: OrganizationTransactionClient,
  input: OrganizationMembershipReplayInput,
): Promise<OrganizationMembershipReplayOutcome> {
  const organizations = await identityRows(
    transaction,
    LOCK_ORGANIZATION_FOR_MUTATION_SQL,
    [input.organizationId],
    { id: 'pg/text@1', status: 'pg/text@1' },
  );
  if (!isRecord(organizations[0])) return 'absent';
  const beforeOwners = ownerCount(
    (
      await identityRows(
        transaction,
        COUNT_ACTIVE_OWNERS_SQL,
        [input.organizationId],
        OWNER_COUNT_CODECS,
      )
    )[0],
  );
  if (beforeOwners === undefined) throw invalidIdentityData();

  const transfer = input.ownershipTransfer;
  const newOwnerChange = transfer
    ? input.changes.find(
        ({ userAccountId, role }) =>
          userAccountId === transfer.newOwnerId && role === 'owner',
      )
    : undefined;
  const changed: MutationMembershipRow[] = [];
  let foundAccount = false;
  let transferTarget: MutationMembershipRow | undefined;
  if (transfer !== undefined && newOwnerChange !== undefined) {
    const account = await transaction.orm.public.UserAccount.where({
      id: transfer.newOwnerId,
    })
      .select('id', 'username', 'status')
      .first();
    if (account?.status !== 'active') return 'new_owner_unavailable';
    foundAccount = true;
    const username = account.username;
    const current = (
      await identityRows(
        transaction,
        REPLAY_MEMBERSHIP_SQL,
        [input.organizationId, transfer.newOwnerId],
        { role: 'pg/text@1', status: 'pg/text@1' },
      )
    )[0];
    const old = replayMemberRow(
      input.organizationId,
      transfer.newOwnerId,
      username,
      current,
    );
    transferTarget = old ?? {
      organizationId: input.organizationId,
      userId: transfer.newOwnerId,
      username,
      role: 'member',
      status: 'disabled',
    };
    const attached = await identityRows(
      transaction,
      REPLAY_ATTACH_OWNER_SQL,
      [input.organizationId, transfer.newOwnerId],
      { role: 'pg/text@1', membership_status: 'pg/text@1' },
    );
    if (attached.length > 0) {
      changed.push({
        organizationId: input.organizationId,
        userId: transfer.newOwnerId,
        username,
        role: old?.role ?? 'member',
        status: old?.status ?? 'disabled',
      });
    }
  }

  for (const change of input.changes) {
    if (transfer !== undefined && change.userAccountId === transfer.newOwnerId)
      continue;
    const account = await transaction.orm.public.UserAccount.where({
      id: change.userAccountId,
    })
      .select('id', 'username', 'status')
      .first();
    if (account === null) continue;
    foundAccount = true;
    const username = account.username;
    const row = (
      await identityRows(
        transaction,
        REPLAY_MEMBERSHIP_SQL,
        [input.organizationId, change.userAccountId],
        { role: 'pg/text@1', status: 'pg/text@1' },
      )
    )[0];
    const current = replayMemberRow(
      input.organizationId,
      change.userAccountId,
      username,
      row,
    );
    if (current?.status !== 'active') {
      if (change.role !== null) {
        if (transfer !== undefined && newOwnerChange !== undefined) continue;
        return 'withdrawn';
      }
      continue;
    }
    if (change.role === null) {
      const updated = mapUpdatedMembership(
        (
          await identityRows(
            transaction,
            DISABLE_MEMBERSHIP_SQL,
            [input.organizationId, change.userAccountId],
            UPDATED_MEMBERSHIP_CODECS,
          )
        )[0],
      );
      if (updated.status !== 'disabled' || updated.role !== current.role)
        throw invalidIdentityData();
      changed.push(current);
    } else if (demotesOrganizationMembershipRole(current.role, change.role)) {
      const updated = mapUpdatedMembership(
        (
          await identityRows(
            transaction,
            CHANGE_ROLE_SQL,
            [input.organizationId, change.userAccountId, change.role],
            UPDATED_MEMBERSHIP_CODECS,
          )
        )[0],
      );
      if (updated.status !== 'active' || updated.role !== change.role)
        throw invalidIdentityData();
      changed.push(current);
    }
  }

  if (changed.length === 0) return foundAccount ? 'unchanged' : 'absent';
  const afterOwners = ownerCount(
    (
      await identityRows(
        transaction,
        COUNT_ACTIVE_OWNERS_SQL,
        [input.organizationId],
        OWNER_COUNT_CODECS,
      )
    )[0],
  );
  if (afterOwners === undefined) throw invalidIdentityData();
  if (beforeOwners > 0 && afterOwners === 0) return 'last_owner';

  const stamp = auditStamp(
    {
      context: { requestId: `restore_${input.entryId}` },
      organizationId: input.organizationId,
    },
    input.actorUserAccountId,
    new Date(),
    'self_declared_operator',
    { entryId: input.entryId, recordedAt: input.recordedAt },
  );
  if (transfer !== undefined && transferTarget !== undefined) {
    await recordOrganizationAuditEvent(
      transaction,
      stamp,
      ownerTransferredAuditDraft(transferTarget),
    );
    // Keep partial transfers in the original stream so a later restore nets both sides.
    const previousOwnerSideStillApplies = input.changes.some(
      ({ userAccountId }) => userAccountId === transfer.previousOwnerId,
    );
    if (previousOwnerSideStillApplies)
      await recordSecurityJournalEntry(transaction, {
        act: 'membership.ownership_transferred',
        organizationId: input.organizationId,
        state: transfer,
      });
    return 'changed';
  }
  for (const target of changed) {
    const change = input.changes.find(
      ({ userAccountId }) => userAccountId === target.userId,
    );
    if (change?.role === null) {
      await recordOrganizationAuditEvent(
        transaction,
        stamp,
        membershipDisabledAuditDraft(target),
      );
      await recordSecurityJournalEntry(transaction, {
        act: 'membership.removed',
        organizationId: input.organizationId,
        userAccountId: target.userId,
        state: { role: target.role },
      });
    } else if (change?.role !== undefined) {
      await recordOrganizationAuditEvent(
        transaction,
        stamp,
        roleChangedAuditDraft(target, change.role),
      );
      await recordSecurityJournalEntry(transaction, {
        act: 'membership.role_demoted',
        organizationId: input.organizationId,
        userAccountId: target.userId,
        state: { fromRole: target.role, toRole: change.role },
      });
    }
  }
  return 'changed';
}

export class PostgresOrganizationMembershipMutationRepository
  implements
    Pick<OrganizationMembershipPort, 'changeRole' | 'disable' | 'transfer'>
{
  constructor(private readonly client: IdentityRepositoryClient) {}

  async changeRole(
    input: ChangeOrganizationMemberRoleInput,
  ): Promise<OrganizationMembershipMutationResult> {
    return runAuthorizedMutation(
      this.client,
      input,
      'change_role',
      (target) =>
        roleChangedAuditDraft(target, input.role, 'insufficient_authority'),
      async ({ transaction, target, stamp, refuse }) => {
        if (target.role === input.role) {
          return mutationResult(target);
        }
        if (
          target.role === 'owner' &&
          (await isLastActiveOwner(transaction, input.organizationId))
        ) {
          refuse(roleChangedAuditDraft(target, input.role, 'owner_required'));
          throw ownerRequired();
        }

        const rows = await identityRows(
          transaction,
          CHANGE_ROLE_SQL,
          [input.organizationId, target.userId, input.role],
          UPDATED_MEMBERSHIP_CODECS,
        );
        const updated = mapUpdatedMembership(rows[0]);
        await recordOrganizationAuditEvent(
          transaction,
          stamp,
          roleChangedAuditDraft(target, updated.role),
        );
        await recordSecurityJournalEntry(transaction, {
          act: demotesOrganizationMembershipRole(target.role, updated.role)
            ? 'membership.role_demoted'
            : 'membership.role_promoted',
          organizationId: input.organizationId,
          userAccountId: target.userId,
          state: { fromRole: target.role, toRole: updated.role },
        });
        // A demotion removes authority the member's API keys still act with;
        // the same transaction surfaces those keys for review or revocation.
        const handledApiKeys = demotesOrganizationMembershipRole(
          target.role,
          updated.role,
        )
          ? mapHandledApiKeys(
              await identityRows(
                transaction,
                MEMBER_HANDLED_API_KEYS_SQL,
                [input.organizationId, target.userId],
                HANDLED_API_KEY_CODECS,
              ),
            )
          : undefined;
        return mutationResult(
          target,
          updated.role,
          updated.status,
          handledApiKeys,
        );
      },
    );
  }

  async disable(
    input: OrganizationMembershipMutationInput,
  ): Promise<OrganizationMembershipMutationResult> {
    return runAuthorizedMutation(
      this.client,
      input,
      'disable',
      (target) =>
        membershipDisabledAuditDraft(target, 'insufficient_authority'),
      async ({ transaction, target, stamp, refuse }) => {
        if (target.status === 'disabled') {
          return mutationResult(target);
        }
        if (
          target.role === 'owner' &&
          (await isLastActiveOwner(transaction, input.organizationId))
        ) {
          refuse(membershipDisabledAuditDraft(target, 'owner_required'));
          throw ownerRequired();
        }

        const rows = await identityRows(
          transaction,
          DISABLE_MEMBERSHIP_SQL,
          [input.organizationId, target.userId],
          UPDATED_MEMBERSHIP_CODECS,
        );
        const updated = mapUpdatedMembership(rows[0]);
        if (updated.status !== 'disabled') {
          throw invalidIdentityData();
        }
        await recordOrganizationAuditEvent(
          transaction,
          stamp,
          membershipDisabledAuditDraft(target),
        );
        await recordSecurityJournalEntry(transaction, {
          act: 'membership.removed',
          organizationId: input.organizationId,
          userAccountId: target.userId,
          state: { role: updated.role },
        });
        // The disabled member's API keys still act with the authority the
        // disable removed; the same transaction surfaces them for review or
        // revocation.
        return mutationResult(
          target,
          updated.role,
          updated.status,
          mapHandledApiKeys(
            await identityRows(
              transaction,
              MEMBER_HANDLED_API_KEYS_SQL,
              [input.organizationId, target.userId],
              HANDLED_API_KEY_CODECS,
            ),
          ),
        );
      },
    );
  }

  async transfer(
    input: OrganizationMembershipMutationInput,
  ): Promise<OrganizationMembershipMutationResult> {
    return runAuthorizedMutation(
      this.client,
      input,
      'transfer',
      (target) => ownerTransferredAuditDraft(target, 'insufficient_authority'),
      async ({ transaction, caller, target, stamp }) => {
        const promotedRows = await identityRows(
          transaction,
          PROMOTE_TRANSFER_TARGET_SQL,
          [input.organizationId, target.userId],
          UPDATED_MEMBERSHIP_CODECS,
        );
        const promoted = mapUpdatedMembership(promotedRows[0]);
        if (promoted.role !== 'owner' || promoted.status !== 'active') {
          throw invalidIdentityData();
        }

        const demotedRows = await identityRows(
          transaction,
          DEMOTE_TRANSFER_CALLER_SQL,
          [input.organizationId, caller.userId],
          DEMOTED_OWNER_CODECS,
        );
        const demoted = demotedRows[0];
        const demotedRole = isRecord(demoted)
          ? membershipRoleValue(demoted, 'role')
          : undefined;
        if (demotedRole !== 'admin') {
          throw invalidIdentityData();
        }

        // Transfer is atomic and produces one event for both role changes.
        await recordOrganizationAuditEvent(
          transaction,
          stamp,
          ownerTransferredAuditDraft(target),
        );
        await recordSecurityJournalEntry(transaction, {
          act: 'membership.ownership_transferred',
          organizationId: input.organizationId,
          state: {
            previousOwnerId: caller.userId,
            newOwnerId: target.userId,
          },
        });
        return mutationResult(target, promoted.role, promoted.status);
      },
    );
  }
}
