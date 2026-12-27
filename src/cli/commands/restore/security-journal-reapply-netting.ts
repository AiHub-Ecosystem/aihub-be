import { internalError } from '@/common/errors/app-error';
import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';
import {
  isEarlierSecurityJournalRecord,
  isLiftEntry,
  liftedBy,
} from './security-journal-lifts';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalPlanItem,
} from './security-journal-reapply-types';

function memberKeys(record: SecurityJournalPayloadRecord): readonly string[] {
  if (record.entry.act === 'membership.ownership_transferred') {
    return [
      `${record.entry.organizationId}:${record.entry.state.previousOwnerId}`,
      `${record.entry.organizationId}:${record.entry.state.newOwnerId}`,
    ];
  }
  if (
    record.entry.act.startsWith('membership.') &&
    'userAccountId' in record.entry
  ) {
    return [`${record.entry.organizationId}:${record.entry.userAccountId}`];
  }
  return [];
}

function memberRoles(record: SecurityJournalPayloadRecord): readonly {
  readonly userAccountId: string;
  readonly role: OrganizationMembershipRole | null;
}[] {
  switch (record.entry.act) {
    case 'membership.ownership_transferred':
      return [
        { userAccountId: record.entry.state.previousOwnerId, role: 'admin' },
        { userAccountId: record.entry.state.newOwnerId, role: 'owner' },
      ];
    case 'membership.removed':
      return [{ userAccountId: record.entry.userAccountId, role: null }];
    case 'membership.reactivated':
      return [
        {
          userAccountId: record.entry.userAccountId,
          role: record.entry.state.role,
        },
      ];
    case 'membership.role_demoted':
    case 'membership.role_promoted':
      return [
        {
          userAccountId: record.entry.userAccountId,
          role: record.entry.state.toRole,
        },
      ];
    case 'api_key.revoked':
    case 'api_key.rotated':
    case 'customer_end_user.erasure_abandoned':
    case 'customer_end_user.erasure_started':
    case 'mfa.factor_enabled':
    case 'mfa.factor_removed':
    case 'mfa.recovery_code_consumed':
    case 'mfa.recovery_codes_regenerated':
    case 'organization.identity_config_set':
    case 'organization.identity_issuer_released':
    case 'organization.restored':
    case 'organization.suspended':
    case 'password.changed':
    case 'password.reset':
    case 'user.closed':
    case 'user.disabled':
    case 'user.erasure_started':
    case 'user.restored':
    case 'user.verification_reopened':
    case 'writing_embed_origin.added':
    case 'writing_embed_origin.removed':
      return [];
  }
}

export function netSecurityJournalEntries(
  records: readonly SecurityJournalPayloadRecord[],
): readonly SecurityJournalPlanItem[] {
  const outcomes = new Map<string, SecurityJournalPlanItem>();
  const sorted = [...records].sort(
    (left, right) =>
      left.recordedAt.localeCompare(right.recordedAt) ||
      left.id.localeCompare(right.id),
  );
  const cancelled = new Set<string>();
  const later = (
    record: SecurityJournalPayloadRecord,
  ): readonly SecurityJournalPayloadRecord[] =>
    sorted.filter((candidate) =>
      isEarlierSecurityJournalRecord(record, candidate),
    );

  for (const record of sorted) {
    if (later(record).some((item) => liftedBy(item, record)))
      cancelled.add(record.id);
  }

  const latestMembership = new Map<string, string>();
  for (const record of [...sorted].reverse()) {
    const keys = memberKeys(record);
    if (keys.length === 0) continue;
    const remaining = keys.filter(
      (memberKey) => !latestMembership.has(memberKey),
    );
    if (remaining.length === 0) {
      cancelled.add(record.id);
    } else {
      for (const memberKey of remaining)
        latestMembership.set(memberKey, record.id);
    }
  }

  for (const record of sorted) {
    const membership = memberKeys(record).length > 0;
    if (cancelled.has(record.id)) {
      outcomes.set(record.id, {
        record,
        outcome: 'cancelled',
        reason: 'superseded_or_lifted',
      });
    } else if (membership) {
      const changes = memberRoles(record).filter(
        ({ userAccountId }) =>
          latestMembership.get(
            `${record.entry.organizationId}:${userAccountId}`,
          ) === record.id,
      );
      outcomes.set(record.id, {
        record,
        outcome: 'apply',
        reason: 'net_membership_state',
        ...(changes.length === 1 && changes[0] !== undefined
          ? { finalRole: changes[0].role }
          : {}),
        ...(record.entry.act === 'membership.ownership_transferred' ||
        changes.length > 1
          ? { membershipChanges: changes }
          : {}),
      });
    } else if (isLiftEntry(record)) {
      outcomes.set(record.id, {
        record,
        outcome: 'nothing_to_do',
        reason: 'lift',
      });
    } else {
      outcomes.set(record.id, {
        record,
        outcome: 'apply',
        reason: 'net_restriction',
      });
    }
  }
  return sorted.map((record) => {
    const item = outcomes.get(record.id);
    if (item === undefined)
      throw internalError('security journal netting lost an entry');
    return item;
  });
}
