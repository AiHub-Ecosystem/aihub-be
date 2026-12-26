import { jsonWebKeyThumbprint } from '@/modules/identity/public/operator-identity-config';
import {
  hasLaterRestriction,
  isEarlierSecurityJournalRecord,
  isLiftEntry,
  sameLiftSubject,
} from './security-journal-lifts';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalPlanItem,
} from './security-journal-reapply-types';

export function emitReviewDetails(
  emit: (line: string) => void,
  record: SecurityJournalPayloadRecord,
): void {
  const entry = record.entry;
  if (entry.act === 'membership.ownership_transferred')
    emit(
      JSON.stringify({
        section: 'ownership_transfer',
        organization_id: entry.organizationId,
        previous_owner_id: entry.state.previousOwnerId,
        new_owner_id: entry.state.newOwnerId,
      }),
    );
  if (entry.act === 'organization.identity_config_set') {
    const keys = entry.state.publicKeysJwks?.keys ?? [];
    emit(
      JSON.stringify({
        section: 'identity_configuration',
        organization_id: entry.organizationId,
        issuer: entry.state.issuer,
        status: entry.state.status,
        jwks_url: entry.state.jwksUrl,
        key_thumbprints: keys.flatMap((key) => {
          const thumbprint = jsonWebKeyThumbprint(key);
          return thumbprint === undefined ? [] : [thumbprint];
        }),
      }),
    );
  }
  if (entry.act === 'organization.identity_issuer_released')
    emit(
      JSON.stringify({
        section: 'identity_configuration',
        organization_id: entry.organizationId,
        issuer: entry.state.issuer,
        status: 'disabled',
        jwks_url: null,
        key_thumbprints: [],
      }),
    );
}

export function emitEntryReview(
  emit: (line: string) => void,
  record: SecurityJournalPayloadRecord,
): void {
  const entry = record.entry;
  const subject =
    entry.act === 'api_key.revoked' || entry.act === 'api_key.rotated'
      ? { api_key_id: entry.state.apiKeyId }
      : entry.act === 'writing_embed_origin.added' ||
          entry.act === 'writing_embed_origin.removed'
        ? { embed_id: entry.state.embedId, origin: entry.state.origin }
        : {};
  emit(
    JSON.stringify({
      entry_id: record.id,
      act: entry.act,
      ...(entry.organizationId === undefined
        ? {}
        : { organization_id: entry.organizationId }),
      ...('userAccountId' in entry
        ? { user_account_id: entry.userAccountId }
        : {}),
      ...subject,
    }),
  );
}

export function withdrawnCommand(
  record: SecurityJournalPayloadRecord,
): string | undefined {
  const target = record.database === 'aihub_sandbox' ? 'sandbox' : 'production';
  switch (record.entry.act) {
    case 'organization.restored':
      return `org:restore --org ${record.entry.organizationId} --actor <username> --target ${target}`;
    case 'user.restored':
      return `user:restore --user ${record.entry.userAccountId} --actor <username> --target ${target}`;
    case 'user.verification_reopened':
      return `user:resend-verification --user ${record.entry.userAccountId} --actor <username> --target ${target}`;
    case 'writing_embed_origin.added': {
      const origin = /^https?:\/\/[A-Za-z0-9._:[\]-]+$/.test(
        record.entry.state.origin,
      )
        ? `'${record.entry.state.origin}'`
        : '<origin>';
      return `writing:embed-origin-add --org ${record.entry.organizationId} --environment ${record.entry.state.environment} --origin ${origin} --actor <username> --target ${target}`;
    }
    case 'customer_end_user.erasure_abandoned':
      return `end-user:erase-abandon --organization ${record.entry.organizationId} --end-user <customer-end-user-id> --reason <reason> --actor <username> --target ${target}`;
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
      return undefined;
  }
}

export function attachesNewOwner(item: SecurityJournalPlanItem): boolean {
  if (item.record.entry.act !== 'membership.ownership_transferred')
    return false;
  const newOwnerId = item.record.entry.state.newOwnerId;
  return (
    item.membershipChanges?.some(
      ({ userAccountId, role }) =>
        userAccountId === newOwnerId && role === 'owner',
    ) ?? false
  );
}

export function isIdentityEntry(record: SecurityJournalPayloadRecord): boolean {
  return (
    record.entry.act === 'organization.identity_config_set' ||
    record.entry.act === 'organization.identity_issuer_released'
  );
}

export function supersededByHeldIdentity(
  record: SecurityJournalPayloadRecord,
  records: readonly SecurityJournalPayloadRecord[],
  held: ReadonlySet<string>,
): boolean {
  return (
    isIdentityEntry(record) &&
    records.some(
      (candidate) =>
        held.has(candidate.id) &&
        isIdentityEntry(candidate) &&
        candidate.entry.organizationId === record.entry.organizationId &&
        isEarlierSecurityJournalRecord(record, candidate),
    )
  );
}

export function startsWithUnheldLift(
  lift: SecurityJournalPayloadRecord,
  records: readonly SecurityJournalPayloadRecord[],
): boolean {
  const earliest = records
    .filter((record) => sameLiftSubject(lift, record))
    .reduce<SecurityJournalPayloadRecord | undefined>(
      (current, record) =>
        current === undefined || isEarlierSecurityJournalRecord(record, current)
          ? record
          : current,
      undefined,
    );
  return earliest !== undefined && isLiftEntry(earliest);
}

export function isWithdrawnLift(
  record: SecurityJournalPayloadRecord,
  all: readonly SecurityJournalPayloadRecord[],
  unheld: readonly SecurityJournalPayloadRecord[],
): boolean {
  return (
    !hasLaterRestriction(record, all) &&
    isLiftEntry(record) &&
    startsWithUnheldLift(record, unheld)
  );
}
