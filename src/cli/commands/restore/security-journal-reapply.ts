import { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import { internalError } from '@/common/errors/app-error';
import { createSecurityJournalAccountReplay } from '@/modules/auth/public/user-account-status';
import { requireHeldFence } from './restore-fence';
import {
  isSecurityJournalAccountAct,
  replaySecurityJournalAccountAct,
} from './security-journal-reapply-account-acts';
import { replaySecurityJournalAct } from './security-journal-reapply-acts';
import { replayEndUserErasureStarted } from './security-journal-reapply-end-user-acts';
import {
  findHeldSecurityJournalEntries,
  markRecord,
} from './security-journal-reapply-markers';
import { netSecurityJournalEntries } from './security-journal-reapply-netting';
import {
  parseSecurityJournalPayload,
  securityJournalSinceBoundary,
} from './security-journal-reapply-plan';
import {
  attachesNewOwner,
  emitEntryReview,
  emitReviewDetails,
  isWithdrawnLift,
  supersededByHeldIdentity,
  withdrawnCommand,
} from './security-journal-reapply-review';
import type {
  PendingReplayState,
  SecurityJournalPayloadRecord,
  SecurityJournalReapplyClient,
} from './security-journal-reapply-types';
import {
  type SecurityJournalErasureFactory,
  type SecurityJournalErasureServices,
  createSecurityJournalErasureServices,
  replayUserAccountClosureAct,
} from './security-journal-reapply-user-account-acts';

type ReplayResult = Awaited<ReturnType<typeof replaySecurityJournalAct>>;
interface RunCounts {
  applied: number;
  wouldApply: number;
  alreadySatisfied: number;
  absent: number;
  unresolved: number;
  withdrawn: number;
}
type WithdrawnEntry = {
  readonly entry_id: string;
  readonly command?: string;
  readonly organization_id?: string;
  readonly user_account_id?: string;
  readonly role?: string | null;
  readonly next_step?: 'organization_owner_or_admin_invites_again';
  readonly operation_id?: string;
};

async function replayPlanItem(
  client: SecurityJournalReapplyClient,
  item: ReturnType<typeof netSecurityJournalEntries>[number],
  input: SecurityJournalReapplyInput,
  actorUserAccountId: string,
  accountReplay: ReturnType<typeof createSecurityJournalAccountReplay>,
  pending: PendingReplayState,
  erasureServices: SecurityJournalErasureServices | undefined,
): Promise<ReplayResult> {
  const entry = item.record.entry;
  if (entry.act === 'user.closed' || entry.act === 'user.erasure_started') {
    if (erasureServices === undefined)
      return {
        outcome: 'unresolved',
        reason: 'erasure_unavailable',
        userAccountId: entry.userAccountId,
      };
    return await replayUserAccountClosureAct(
      client,
      item,
      input.actor,
      pending.ownerOrganizations,
      pending.closedAccounts,
      erasureServices,
      input.apply,
    );
  }
  if (entry.act === 'customer_end_user.erasure_started')
    return await replayEndUserErasureStarted(
      client,
      item.record,
      input.actor,
      input.apply,
    );
  if (isSecurityJournalAccountAct(entry))
    return await replaySecurityJournalAccountAct(
      client,
      item,
      actorUserAccountId,
      input.apply,
      accountReplay,
    );
  return await replaySecurityJournalAct(
    client,
    item,
    actorUserAccountId,
    input.apply,
    entry.organizationId !== undefined &&
      pending.ownerOrganizations.has(entry.organizationId),
    pending.releasedIssuers,
  );
}

function recordReplayResult(
  result: ReplayResult,
  item: ReturnType<typeof netSecurityJournalEntries>[number],
  counts: RunCounts,
  held: Set<string>,
  organizations: Set<string>,
  users: Set<string>,
  withdrawn: WithdrawnEntry[],
): void {
  switch (result.outcome) {
    case 'absent':
      counts.absent += 1;
      break;
    case 'withdrawn':
      counts.withdrawn += 1;
      if (result.organizationId !== undefined)
        organizations.add(result.organizationId);
      withdrawn.push({
        entry_id: item.record.id,
        ...(result.organizationId === undefined
          ? {}
          : { organization_id: result.organizationId }),
        ...(result.userAccountId === undefined
          ? {}
          : { user_account_id: result.userAccountId }),
        ...(result.finalRole === undefined ? {} : { role: result.finalRole }),
        next_step: 'organization_owner_or_admin_invites_again',
      });
      break;
    case 'unresolved':
      counts.unresolved += 1;
      if (result.organizationId !== undefined)
        organizations.add(result.organizationId);
      if (result.userAccountId !== undefined) users.add(result.userAccountId);
      break;
    case 'held':
      held.add(item.record.id);
      break;
    case 'applied':
      counts.applied += 1;
      break;
    case 'would_apply':
      counts.wouldApply += 1;
      break;
    case 'already_satisfied':
      counts.alreadySatisfied += 1;
      break;
  }
  for (const organizationId of result.contactOrganizationIds ?? [])
    organizations.add(organizationId);
  if (result.contactUserAccountId !== undefined)
    users.add(result.contactUserAccountId);
}

export interface SecurityJournalReapplyInput {
  readonly databaseUrl: string;
  readonly database: 'aihub' | 'aihub_sandbox';
  readonly actor: string;
  readonly since: string;
  readonly apply: boolean;
  readonly allowEmpty: boolean;
  readonly payload: string;
  readonly client?: SecurityJournalReapplyClient;
  readonly erasureFactory?: SecurityJournalErasureFactory;
  readonly env?: NodeJS.ProcessEnv;
  readonly emit?: (line: string) => void;
}

async function settlePlanItem(
  client: SecurityJournalReapplyClient,
  item: ReturnType<typeof netSecurityJournalEntries>[number],
  records: readonly SecurityJournalPayloadRecord[],
  unheldRecords: readonly SecurityJournalPayloadRecord[],
  apply: boolean,
  emit: (line: string) => void,
): Promise<string | undefined> {
  if (apply) await markRecord(client, item.record);
  emit(
    JSON.stringify({
      entry_id: item.record.id,
      outcome: item.outcome,
      reason: item.reason,
    }),
  );
  if (
    item.reason !== 'lift' ||
    !isWithdrawnLift(item.record, records, unheldRecords)
  )
    return undefined;
  return withdrawnCommand(item.record);
}

function trackPendingReplayState(
  item: ReturnType<typeof netSecurityJournalEntries>[number],
  result: Awaited<ReturnType<typeof replaySecurityJournalAct>>,
  pending: PendingReplayState,
): void {
  if (
    attachesNewOwner(item) &&
    item.record.entry.organizationId !== undefined &&
    (result.outcome === 'would_apply' || result.outcome === 'applied')
  )
    pending.ownerOrganizations.add(item.record.entry.organizationId);
  if (
    item.record.entry.act === 'user.closed' &&
    (result.outcome === 'would_apply' || result.outcome === 'applied')
  )
    pending.closedAccounts.add(item.record.entry.userAccountId);
  if (
    result.freedIssuer !== undefined &&
    (result.outcome === 'would_apply' || result.outcome === 'applied')
  )
    pending.releasedIssuers.add(result.freedIssuer);
  if (
    item.record.entry.act === 'organization.identity_config_set' &&
    (result.outcome === 'would_apply' || result.outcome === 'applied')
  )
    pending.identitySets.add(item.record.entry.organizationId);
}

export async function runSecurityJournalReapplyCommand(
  input: SecurityJournalReapplyInput,
): Promise<{ readonly unresolved: number }> {
  const emit = input.emit ?? console.log;
  if (input.actor.trim() === '') throw internalError('--actor is required');
  const point = new Date(input.since);
  if (!Number.isFinite(point.getTime()))
    throw internalError('--since must be an ISO timestamp');
  requireHeldFence(input.env ?? process.env, point.toISOString(), {
    mismatchMessage: '--since does not match the restore fence',
  });
  if (input.payload.length === 0 && !input.allowEmpty) {
    throw internalError(
      'security journal input is empty; pass --allow-empty true to continue',
    );
  }
  const allRecords =
    input.payload.length === 0
      ? []
      : parseSecurityJournalPayload(input.payload, input.database);
  const boundary = securityJournalSinceBoundary(point.toISOString());
  const records = allRecords.filter(({ recordedAt }) => recordedAt >= boundary);
  emit(
    JSON.stringify({
      event: 'security_journal_input',
      count_read: allRecords.length,
      count_dropped_before_boundary: allRecords.length - records.length,
      earliest: allRecords[0]?.recordedAt ?? null,
      newest: allRecords.at(-1)?.recordedAt ?? null,
    }),
  );
  const ownsClient = input.client === undefined;
  const accountReplay = createSecurityJournalAccountReplay();
  const client =
    input.client ??
    (await createOperatorAuthClient(input.databaseUrl, 'runtime'));
  let erasureServices: SecurityJournalErasureServices | undefined;
  try {
    // The restore fence has stopped every app slot, so no Redis cache can refill during replay.
    const actor = await client.userAccount.findUnique({
      where: { username: input.actor },
      select: { id: true, status: true },
    });
    if (actor?.status !== 'active')
      throw internalError(
        '--actor must name an active User Account in the target database',
      );
    const held = new Set(await findHeldSecurityJournalEntries(client, records));
    const plan = netSecurityJournalEntries(records);
    const unheldRecords = records.filter(({ id }) => !held.has(id));
    const needsErasure = plan.some(
      (item) =>
        item.outcome === 'apply' &&
        !held.has(item.record.id) &&
        (item.record.entry.act === 'user.closed' ||
          item.record.entry.act === 'user.erasure_started'),
    );
    if (needsErasure) {
      try {
        erasureServices = await (
          input.erasureFactory ?? createSecurityJournalErasureServices
        )({
          client,
          databaseUrl: input.databaseUrl,
          runtimeScope: input.database === 'aihub' ? 'production' : 'sandbox',
        });
      } catch {
        erasureServices = undefined;
      }
    }
    const pending: PendingReplayState = {
      ownerOrganizations: new Set(),
      closedAccounts: new Set(),
      releasedIssuers: new Set(),
      identitySets: new Set(),
    };
    // Attach a replacement owner before demotions so the last-owner guard holds in one pass.
    const executionPlan = [...plan].sort(
      (left, right) =>
        Number(attachesNewOwner(right)) - Number(attachesNewOwner(left)),
    );
    const counts: RunCounts = {
      applied: 0,
      wouldApply: 0,
      alreadySatisfied: 0,
      absent: 0,
      unresolved: 0,
      withdrawn: 0,
    };
    let cancelled = 0;
    let nothingToDo = 0;
    const organizationsToContact = new Set<string>();
    const usersToContact = new Set<string>();
    const withdrawn: WithdrawnEntry[] = [];
    for (const plannedItem of executionPlan) {
      emitEntryReview(emit, plannedItem.record);
      if (held.has(plannedItem.record.id)) {
        emit(
          JSON.stringify({ entry_id: plannedItem.record.id, outcome: 'held' }),
        );
        continue;
      }
      const item =
        plannedItem.outcome === 'apply' &&
        supersededByHeldIdentity(plannedItem.record, records, held)
          ? {
              ...plannedItem,
              outcome: 'cancelled' as const,
              reason: 'superseded_by_held_identity',
            }
          : plannedItem;
      if (item.outcome !== 'apply') {
        let command: string | undefined;
        try {
          command = await settlePlanItem(
            client,
            item,
            records,
            unheldRecords,
            input.apply,
            emit,
          );
        } catch {
          counts.unresolved += 1;
          emit(
            JSON.stringify({
              entry_id: item.record.id,
              outcome: 'unresolved',
              reason: 'marker_failed',
            }),
          );
          continue;
        }
        if (item.outcome === 'cancelled') cancelled += 1;
        else nothingToDo += 1;
        if (command !== undefined)
          withdrawn.push({
            entry_id: item.record.id,
            command,
            ...(item.record.entry.act === 'customer_end_user.erasure_abandoned'
              ? { operation_id: item.record.entry.state.operationId }
              : {}),
          });
        continue;
      }
      if (
        !input.apply &&
        item.record.entry.act === 'organization.identity_issuer_released' &&
        pending.identitySets.has(item.record.entry.organizationId)
      ) {
        pending.releasedIssuers.add(item.record.entry.state.issuer);
        emitReviewDetails(emit, item.record);
        emit(
          JSON.stringify({ entry_id: item.record.id, outcome: 'would_apply' }),
        );
        counts.wouldApply += 1;
        continue;
      }
      emitReviewDetails(emit, item.record);
      let result: Awaited<ReturnType<typeof replaySecurityJournalAct>>;
      try {
        result = await replayPlanItem(
          client,
          item,
          input,
          actor.id,
          accountReplay,
          pending,
          erasureServices,
        );
      } catch {
        result = {
          outcome: 'unresolved',
          reason: 'act_failed',
          ...(item.record.entry.organizationId === undefined
            ? { userAccountId: item.record.entry.userAccountId }
            : { organizationId: item.record.entry.organizationId }),
        };
      }
      emit(
        JSON.stringify({
          entry_id: item.record.id,
          outcome: result.outcome,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
        }),
      );
      recordReplayResult(
        result,
        item,
        counts,
        held,
        organizationsToContact,
        usersToContact,
        withdrawn,
      );
      trackPendingReplayState(item, result, pending);
    }
    const result = {
      held: held.size,
      cancelled,
      nothing_to_do: nothingToDo,
      applied: counts.applied,
      would_apply: counts.wouldApply,
      already_satisfied: counts.alreadySatisfied,
      absent: counts.absent,
      unresolved: counts.unresolved,
      withdrawn: counts.withdrawn,
    };
    emit(
      JSON.stringify({
        event: 'security_journal_contacts',
        organizations: [...organizationsToContact].sort(),
        user_accounts: [...usersToContact].sort(),
      }),
    );
    emit(
      JSON.stringify({
        event: 'security_journal_withdrawn_after_restore_point',
        entries: withdrawn,
      }),
    );
    emit(
      JSON.stringify({
        event: 'security_journal_reapply',
        mode: input.apply ? 'apply' : 'preview',
        ...result,
      }),
    );
    if (counts.unresolved > 0)
      throw internalError(
        `security journal reapply has ${counts.unresolved} unresolved entry or entries`,
      );
    return { unresolved: counts.unresolved };
  } finally {
    try {
      if (erasureServices !== undefined) await erasureServices.closeStorage();
    } finally {
      if (ownsClient) await client.close();
    }
  }
}
