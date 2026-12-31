import { internalError } from '@/common/errors/app-error';
import { revokeOperatorApiKeyInTransaction } from '@/modules/identity/api-keys/infrastructure/postgres-operator-api-key.repository';
import type { OrganizationMembershipRole } from '@/modules/identity/membership/application/organization-membership.port';
import { replayOrganizationMembershipInTransaction } from '@/modules/identity/membership/infrastructure/postgres-organization-membership-mutation.repository';
import {
  replayIdentityConfigSetInTransaction,
  replayIdentityIssuerReleaseInTransaction,
} from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-config-replay';
import { isIssuerConflict } from '@/modules/identity/organization-identity-configuration/infrastructure/postgres-organization-identity-config.repository';
import { replayOrganizationStatus } from '@/modules/identity/organizations/infrastructure/postgres-organization-status.repository';
import { PostgresOrganizationAuditRecorder } from '@/modules/identity/shared/infrastructure/postgres-organization-audit-recorder';
import {
  type OrganizationTransactionClient,
  markSecurityJournalEntry,
  organizationTransaction,
} from '@/modules/persistence/persistence.module';
import { replayWritingEmbedOriginRemovalInTransaction } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-config.repository';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalPlanItem,
  SecurityJournalReapplyClient,
} from './security-journal-reapply-types';

export interface SecurityJournalActResult {
  readonly outcome:
    | 'absent'
    | 'held'
    | 'applied'
    | 'withdrawn'
    | 'already_satisfied'
    | 'would_apply'
    | 'unresolved';
  readonly reason?: string;
  readonly organizationId?: string;
  readonly userAccountId?: string;
  readonly contactOrganizationIds?: readonly string[];
  readonly contactUserAccountId?: string;
  readonly finalRole?: OrganizationMembershipRole | null;
  readonly freedIssuer?: string;
}

const auditRecorder = new PostgresOrganizationAuditRecorder();

class UnresolvedReplayRollback extends Error {
  constructor(readonly result: SecurityJournalActResult) {
    super('security journal replay left unresolved');
  }
}

class PreviewReplayRollback extends Error {
  constructor(readonly result: SecurityJournalActResult) {
    super('security journal preview rollback');
  }
}

function mapReplayOutcome(
  outcome:
    | 'absent'
    | 'key_not_found'
    | 'subject_mismatch'
    | 'already_satisfied'
    | 'unchanged'
    | 'applied'
    | 'changed'
    | 'revoked',
  organizationId: string,
): SecurityJournalActResult {
  switch (outcome) {
    case 'absent':
    case 'key_not_found':
      return { outcome: 'absent' };
    case 'subject_mismatch':
      return {
        outcome: 'unresolved',
        reason: 'subject_mismatch',
        organizationId,
      };
    case 'already_satisfied':
    case 'unchanged':
      return { outcome: 'already_satisfied' };
    case 'applied':
    case 'changed':
    case 'revoked':
      return { outcome: 'applied' };
  }
}

function completed(
  result: SecurityJournalActResult,
  apply: boolean,
): SecurityJournalActResult {
  if (result.outcome === 'unresolved')
    throw new UnresolvedReplayRollback(result);
  if (!apply) {
    throw new PreviewReplayRollback(
      result.outcome === 'applied'
        ? { ...result, outcome: 'would_apply' }
        : result,
    );
  }
  return result;
}

export async function runOrganizationAct(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  apply: boolean,
  body: (
    tx: OrganizationTransactionClient,
  ) => Promise<SecurityJournalActResult>,
): Promise<SecurityJournalActResult> {
  // Each entry is previewed on the restored state, so earlier entries may change its apply outcome.
  const organizationId = record.entry.organizationId;
  if (organizationId === undefined)
    throw internalError('organization replay received an account entry');
  return await runMarkedAct(
    record,
    apply,
    async (work) => await organizationTransaction(client, organizationId, work),
    body,
  );
}

async function runMarkedAct(
  record: SecurityJournalPayloadRecord,
  apply: boolean,
  transact: (
    work: (
      tx: OrganizationTransactionClient,
    ) => Promise<SecurityJournalActResult>,
  ) => Promise<SecurityJournalActResult>,
  body: (
    tx: OrganizationTransactionClient,
  ) => Promise<SecurityJournalActResult>,
  beforeMarker?: (tx: OrganizationTransactionClient) => Promise<void>,
): Promise<SecurityJournalActResult> {
  try {
    return await transact(async (tx) => {
      await beforeMarker?.(tx);
      const inserted = await markSecurityJournalEntry(tx, record);
      if (!inserted) {
        const result: SecurityJournalActResult = { outcome: 'held' };
        return apply ? result : completed(result, false);
      }
      return completed(await body(tx), apply);
    });
  } catch (error) {
    if (error instanceof UnresolvedReplayRollback) return error.result;
    if (error instanceof PreviewReplayRollback) return error.result;
    throw error;
  }
}

export async function runAccountAct(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  apply: boolean,
  body: (
    tx: OrganizationTransactionClient,
  ) => Promise<SecurityJournalActResult>,
  beforeMarker?: (tx: OrganizationTransactionClient) => Promise<void>,
): Promise<SecurityJournalActResult> {
  return await runMarkedAct(
    record,
    apply,
    async (work) => await client.transaction(work),
    body,
    beforeMarker,
  );
}

async function replayApiKey(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  actorUserAccountId: string,
  apply: boolean,
): Promise<SecurityJournalActResult> {
  const entry = record.entry;
  if (entry.act !== 'api_key.revoked' && entry.act !== 'api_key.rotated')
    throw internalError('API key replay received another act');
  const organizationId = entry.organizationId;
  const apiKeyId = entry.state.apiKeyId;
  const replacementId =
    entry.act === 'api_key.rotated' ? entry.state.replacementId : undefined;
  const attachContact = async (
    result: SecurityJournalActResult,
    tx: OrganizationTransactionClient,
  ): Promise<SecurityJournalActResult> => {
    if (replacementId === undefined) return result;
    const replacement = await tx.orm.public.ApiKey.where({
      id: replacementId,
      organizationId,
    })
      .select('id')
      .first();
    return replacement === null
      ? { ...result, contactOrganizationIds: [organizationId] }
      : result;
  };
  return await runOrganizationAct(client, record, apply, async (tx) => {
    const result = await revokeOperatorApiKeyInTransaction(tx, {
      apiKeyId,
      expectedOrganizationId: organizationId,
      actorUserAccountId,
      requestId: `restore_${record.id}`,
      occurredAt: new Date(),
      journalStamp: { entryId: record.id, recordedAt: record.recordedAt },
    });
    const mapped = mapReplayOutcome(result.kind, organizationId);
    return await attachContact(mapped, tx);
  });
}

async function replayWritingEmbedOrigin(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  actorUserAccountId: string,
  apply: boolean,
): Promise<SecurityJournalActResult> {
  const entry = record.entry;
  if (entry.act !== 'writing_embed_origin.removed')
    throw internalError('Writing embed replay received another act');
  const input = {
    organizationId: entry.organizationId,
    embedId: entry.state.embedId,
    environment: entry.state.environment,
    origin: entry.state.origin,
    actorUserAccountId,
    entryId: record.id,
    recordedAt: record.recordedAt,
  };
  return await runOrganizationAct(client, record, apply, async (tx) =>
    mapReplayOutcome(
      await replayWritingEmbedOriginRemovalInTransaction(
        tx,
        auditRecorder,
        input,
      ),
      entry.organizationId,
    ),
  );
}

async function replaySuspension(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  actorUserAccountId: string,
  apply: boolean,
): Promise<SecurityJournalActResult> {
  if (record.entry.act !== 'organization.suspended')
    throw internalError('suspension replay received another act');
  const organizationId = record.entry.organizationId;
  return await runOrganizationAct(client, record, apply, async (tx) => {
    const outcome = await replayOrganizationStatus(tx, {
      organizationId,
      actorUserAccountId,
      entryId: record.id,
      recordedAt: record.recordedAt,
    });
    return mapReplayOutcome(outcome, organizationId);
  });
}

async function replayMembership(
  client: SecurityJournalReapplyClient,
  item: SecurityJournalPlanItem,
  actorUserAccountId: string,
  apply: boolean,
  pendingOwnerOrganization: boolean,
): Promise<SecurityJournalActResult> {
  const entry = item.record.entry;
  if (
    entry.act !== 'membership.ownership_transferred' &&
    entry.act !== 'membership.reactivated' &&
    entry.act !== 'membership.removed' &&
    entry.act !== 'membership.role_demoted' &&
    entry.act !== 'membership.role_promoted'
  )
    throw internalError('membership replay received another act');
  const organizationId = entry.organizationId;
  const changes =
    item.membershipChanges ??
    (entry.userAccountId !== undefined && item.finalRole !== undefined
      ? [{ userAccountId: entry.userAccountId, role: item.finalRole }]
      : []);
  const ownershipTransfer =
    entry.act === 'membership.ownership_transferred'
      ? {
          previousOwnerId: entry.state.previousOwnerId,
          newOwnerId: entry.state.newOwnerId,
        }
      : undefined;
  return await runOrganizationAct(client, item.record, apply, async (tx) => {
    const result = await replayOrganizationMembershipInTransaction(tx, {
      organizationId,
      actorUserAccountId,
      entryId: item.record.id,
      recordedAt: item.record.recordedAt,
      changes,
      ...(ownershipTransfer === undefined ? {} : { ownershipTransfer }),
    });
    if (result === 'last_owner' && !apply && pendingOwnerOrganization)
      return { outcome: 'applied' };
    if (result === 'last_owner')
      return { outcome: 'unresolved', reason: 'last_owner', organizationId };
    if (result === 'new_owner_unavailable')
      return {
        outcome: 'unresolved',
        reason: 'new_owner_unavailable',
        organizationId,
      };
    if (result === 'withdrawn')
      return {
        outcome: 'withdrawn',
        reason: 'membership_absent_or_disabled',
        organizationId,
        ...(changes.length === 1 && changes[0] !== undefined
          ? {
              userAccountId: changes[0].userAccountId,
              finalRole: changes[0].role,
            }
          : {}),
      };
    if (result === 'absent') return { outcome: 'absent' };
    return { outcome: result === 'changed' ? 'applied' : 'already_satisfied' };
  });
}

async function replayIdentityConfiguration(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  actorUserAccountId: string,
  apply: boolean,
  pendingReleasedIssuers: ReadonlySet<string>,
): Promise<SecurityJournalActResult> {
  const entry = record.entry;
  if (
    entry.act !== 'organization.identity_config_set' &&
    entry.act !== 'organization.identity_issuer_released'
  )
    throw internalError('identity configuration replay received another act');
  try {
    return await runOrganizationAct(client, record, apply, async (tx) => {
      const result =
        entry.act === 'organization.identity_config_set'
          ? await replayIdentityConfigSetInTransaction(tx, {
              organizationId: entry.organizationId,
              actorUserAccountId,
              entryId: record.id,
              recordedAt: record.recordedAt,
              ...entry.state,
            })
          : await replayIdentityIssuerReleaseInTransaction(tx, {
              organizationId: entry.organizationId,
              actorUserAccountId,
              entryId: record.id,
              recordedAt: record.recordedAt,
              ...entry.state,
            });
      if (result.outcome === 'invalid_configuration')
        return {
          outcome: 'unresolved',
          reason: 'invalid_configuration',
          organizationId: entry.organizationId,
        };
      if (result.outcome === 'subject_mismatch')
        return {
          outcome: 'unresolved',
          reason: 'subject_mismatch',
          organizationId: entry.organizationId,
        };
      return {
        outcome:
          result.outcome === 'changed'
            ? 'applied'
            : result.outcome === 'absent'
              ? 'absent'
              : 'already_satisfied',
        ...(result.outcome === 'changed' && result.freedIssuer !== undefined
          ? { freedIssuer: result.freedIssuer }
          : {}),
      };
    });
  } catch (error) {
    if (!isIssuerConflict(error)) throw error;
    if (
      !apply &&
      entry.act === 'organization.identity_config_set' &&
      pendingReleasedIssuers.has(entry.state.issuer)
    )
      return { outcome: 'would_apply' };
    return {
      outcome: 'unresolved',
      reason: 'issuer_claimed_elsewhere',
      organizationId: entry.organizationId,
    };
  }
}

export async function replaySecurityJournalAct(
  client: SecurityJournalReapplyClient,
  item: SecurityJournalPlanItem,
  actorUserAccountId: string,
  apply: boolean,
  pendingOwnerOrganization = false,
  pendingReleasedIssuers: ReadonlySet<string> = new Set(),
): Promise<SecurityJournalActResult> {
  const record = item.record;
  switch (record.entry.act) {
    case 'organization.suspended':
      return await replaySuspension(client, record, actorUserAccountId, apply);
    case 'api_key.revoked':
    case 'api_key.rotated':
      return await replayApiKey(client, record, actorUserAccountId, apply);
    case 'writing_embed_origin.removed':
      return await replayWritingEmbedOrigin(
        client,
        record,
        actorUserAccountId,
        apply,
      );
    case 'membership.ownership_transferred':
    case 'membership.reactivated':
    case 'membership.removed':
    case 'membership.role_demoted':
    case 'membership.role_promoted':
      return await replayMembership(
        client,
        item,
        actorUserAccountId,
        apply,
        pendingOwnerOrganization,
      );
    case 'customer_end_user.erasure_abandoned':
    case 'customer_end_user.erasure_started':
    case 'mfa.factor_enabled':
    case 'mfa.factor_removed':
    case 'mfa.recovery_code_consumed':
    case 'mfa.recovery_codes_regenerated':
    case 'organization.restored':
    case 'password.changed':
    case 'password.reset':
    case 'user.closed':
    case 'user.disabled':
    case 'user.erasure_started':
    case 'user.restored':
    case 'user.verification_reopened':
    case 'writing_embed_origin.added':
      throw internalError(
        'security journal act was routed to the wrong replay',
      );
    case 'organization.identity_config_set':
    case 'organization.identity_issuer_released':
      return await replayIdentityConfiguration(
        client,
        record,
        actorUserAccountId,
        apply,
        pendingReleasedIssuers,
      );
  }
}
