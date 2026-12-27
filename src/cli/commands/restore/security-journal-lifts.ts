import type { SecurityJournalPayloadRecord } from './security-journal-reapply-types';

export function isEarlierSecurityJournalRecord(
  left: SecurityJournalPayloadRecord,
  right: SecurityJournalPayloadRecord,
): boolean {
  return (
    left.recordedAt < right.recordedAt ||
    (left.recordedAt === right.recordedAt && left.id < right.id)
  );
}

export function isLiftEntry(record: SecurityJournalPayloadRecord): boolean {
  switch (record.entry.act) {
    case 'organization.restored':
    case 'user.restored':
    case 'user.verification_reopened':
    case 'writing_embed_origin.added':
    case 'customer_end_user.erasure_abandoned':
      return true;
    case 'api_key.revoked':
    case 'api_key.rotated':
    case 'customer_end_user.erasure_started':
    case 'membership.ownership_transferred':
    case 'membership.removed':
    case 'membership.reactivated':
    case 'membership.role_demoted':
    case 'membership.role_promoted':
    case 'mfa.factor_enabled':
    case 'mfa.factor_removed':
    case 'mfa.recovery_code_consumed':
    case 'mfa.recovery_codes_regenerated':
    case 'organization.identity_config_set':
    case 'organization.identity_issuer_released':
    case 'organization.suspended':
    case 'password.changed':
    case 'password.reset':
    case 'user.closed':
    case 'user.disabled':
    case 'user.erasure_started':
    case 'writing_embed_origin.removed':
      return false;
  }
}

export function sameLiftSubject(
  left: SecurityJournalPayloadRecord,
  right: SecurityJournalPayloadRecord,
): boolean {
  const a = left.entry;
  const b = right.entry;
  if (
    (a.act === 'organization.restored' || a.act === 'organization.suspended') &&
    (b.act === 'organization.restored' || b.act === 'organization.suspended')
  )
    return a.organizationId === b.organizationId;
  if (
    (a.act === 'user.disabled' ||
      a.act === 'user.restored' ||
      a.act === 'user.verification_reopened') &&
    (b.act === 'user.disabled' ||
      b.act === 'user.restored' ||
      b.act === 'user.verification_reopened')
  )
    return a.userAccountId === b.userAccountId;
  if (
    (a.act === 'writing_embed_origin.added' ||
      a.act === 'writing_embed_origin.removed') &&
    (b.act === 'writing_embed_origin.added' ||
      b.act === 'writing_embed_origin.removed')
  )
    return (
      a.organizationId === b.organizationId &&
      a.state.embedId === b.state.embedId &&
      a.state.environment === b.state.environment &&
      a.state.origin === b.state.origin
    );
  if (
    (a.act === 'customer_end_user.erasure_started' ||
      a.act === 'customer_end_user.erasure_abandoned') &&
    (b.act === 'customer_end_user.erasure_started' ||
      b.act === 'customer_end_user.erasure_abandoned')
  )
    return (
      a.organizationId === b.organizationId &&
      a.state.operationId === b.state.operationId
    );
  return false;
}

export function liftsRestriction(
  restriction: SecurityJournalPayloadRecord,
  lift: SecurityJournalPayloadRecord,
): boolean {
  return (
    !isLiftEntry(restriction) &&
    isLiftEntry(lift) &&
    sameLiftSubject(restriction, lift)
  );
}

export function liftedBy(
  lift: SecurityJournalPayloadRecord,
  restriction: SecurityJournalPayloadRecord,
): boolean {
  return (
    isEarlierSecurityJournalRecord(restriction, lift) &&
    liftsRestriction(restriction, lift)
  );
}

export function hasLaterRestriction(
  lift: SecurityJournalPayloadRecord,
  records: readonly SecurityJournalPayloadRecord[],
): boolean {
  return records.some(
    (restriction) =>
      isEarlierSecurityJournalRecord(lift, restriction) &&
      (liftsRestriction(restriction, lift) ||
        ((lift.entry.act === 'user.restored' ||
          lift.entry.act === 'user.verification_reopened') &&
          (restriction.entry.act === 'user.closed' ||
            restriction.entry.act === 'user.erasure_started') &&
          lift.entry.userAccountId === restriction.entry.userAccountId) ||
        (lift.entry.act === 'customer_end_user.erasure_abandoned' &&
          restriction.entry.act === 'customer_end_user.erasure_started' &&
          lift.entry.organizationId === restriction.entry.organizationId &&
          lift.entry.state.endUserId === restriction.entry.state.endUserId)),
  );
}
