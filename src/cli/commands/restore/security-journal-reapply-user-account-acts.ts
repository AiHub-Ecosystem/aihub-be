import { createErasure } from '@/cli/commands/users/user-account-closure';
import { internalError } from '@/common/errors/app-error';
import { createOperatorUserAccountClosureRepository } from '@/modules/auth/public/user-account-status';
import type {
  EraseUserAccountPort,
  UserAccountErasureStatusReader,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';
import type { SecurityJournalActResult } from './security-journal-reapply-acts';
import { markRecord } from './security-journal-reapply-markers';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalPlanItem,
  SecurityJournalReapplyClient,
} from './security-journal-reapply-types';

export interface SecurityJournalErasureServices {
  readonly repository: EraseUserAccountPort;
  readonly statusReader: UserAccountErasureStatusReader;
  closeStorage(): Promise<void>;
}

export type SecurityJournalErasureFactory = (input: {
  readonly client: SecurityJournalReapplyClient;
  readonly databaseUrl: string;
  readonly runtimeScope: 'production' | 'sandbox';
}) => Promise<SecurityJournalErasureServices>;

export async function createSecurityJournalErasureServices(input: {
  readonly client: SecurityJournalReapplyClient;
  readonly databaseUrl: string;
  readonly runtimeScope: 'production' | 'sandbox';
}): Promise<SecurityJournalErasureServices> {
  const wiring = await createErasure({
    client: input.client,
    databaseUrl: input.databaseUrl,
    runtimeScope: input.runtimeScope,
  });
  return {
    repository: wiring.repository,
    statusReader: wiring.statusReader,
    closeStorage: async () => await wiring.storage.close(),
  };
}

async function marked(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  result: SecurityJournalActResult,
  apply: boolean,
): Promise<SecurityJournalActResult> {
  if (!apply) return result;
  try {
    return (await markRecord(client, record)) ? result : { outcome: 'held' };
  } catch {
    return { outcome: 'unresolved', reason: 'marker_failed' };
  }
}

async function eraseAccount(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  services: SecurityJournalErasureServices,
  pendingClosedAccounts: ReadonlySet<string>,
  apply: boolean,
): Promise<SecurityJournalActResult> {
  if (record.entry.act !== 'user.erasure_started')
    throw internalError('User erasure replay received another act');
  const userAccountId = record.entry.userAccountId;
  const account = await client.userAccount.findUnique({
    where: { id: userAccountId },
    select: { status: true },
  });
  if (account === null)
    return await marked(client, record, { outcome: 'absent' }, apply);
  if (account.status !== 'closed') {
    if (!apply && pendingClosedAccounts.has(userAccountId))
      return { outcome: 'would_apply' };
    return {
      outcome: 'unresolved',
      reason: 'not_closed',
      userAccountId,
    };
  }
  const prior = await services.statusReader.readStatus(userAccountId);
  if (prior?.status === 'completed')
    return await marked(
      client,
      record,
      { outcome: 'already_satisfied' },
      apply,
    );
  if (!apply) return { outcome: 'would_apply' };
  try {
    const result = await services.repository.erase(userAccountId);
    if (result.kind === 'incomplete' || result.kind === 'not_closed')
      return { outcome: 'unresolved', reason: 'erasure_incomplete' };
    if (result.kind === 'not_found')
      return await marked(client, record, { outcome: 'absent' }, apply);
    return await marked(client, record, { outcome: 'applied' }, apply);
  } catch {
    return { outcome: 'unresolved', reason: 'erasure_incomplete' };
  }
}

export async function replayUserAccountClosureAct(
  client: SecurityJournalReapplyClient,
  item: SecurityJournalPlanItem,
  actorUsername: string,
  pendingOwnerOrganizations: ReadonlySet<string>,
  pendingClosedAccounts: ReadonlySet<string>,
  services: SecurityJournalErasureServices,
  apply: boolean,
): Promise<SecurityJournalActResult> {
  const record = item.record;
  if (record.entry.act === 'user.erasure_started')
    return await eraseAccount(
      client,
      record,
      services,
      pendingClosedAccounts,
      apply,
    );
  if (record.entry.act !== 'user.closed')
    throw internalError('Account closure replay received another act');

  // Closure and erasure own separate transactions; mark only after both commit.
  const userAccountId = record.entry.userAccountId;
  const prior = await services.statusReader.readStatus(userAccountId);
  const closure = createOperatorUserAccountClosureRepository(
    client,
    releaseClosingAccountMemberships,
  );
  const result = await closure.closeUserAccount({
    user: userAccountId,
    actorUsername,
    reason: record.entry.state.reason,
    requestId: `restore_${record.id}`,
    occurredAt: new Date(),
    dryRun: !apply,
  });
  switch (result.kind) {
    case 'user_not_found':
      return await marked(client, record, { outcome: 'absent' }, apply);
    case 'would_close':
      return { outcome: 'would_apply' };
    case 'closed':
    case 'unchanged': {
      if (result.kind === 'unchanged' && prior?.status === 'completed')
        return await marked(
          client,
          record,
          { outcome: 'already_satisfied' },
          apply,
        );
      if (!apply) return { outcome: 'would_apply' };
      try {
        const erased = await services.repository.erase(userAccountId);
        if (erased.kind !== 'erased')
          return { outcome: 'unresolved', reason: 'erasure_incomplete' };
      } catch {
        return { outcome: 'unresolved', reason: 'erasure_incomplete' };
      }
      return await marked(client, record, { outcome: 'applied' }, apply);
    }
    case 'sole_owner': {
      const organizations = result.organizations.map(({ id }) => id);
      if (
        !apply &&
        organizations.every((id) => pendingOwnerOrganizations.has(id))
      )
        return { outcome: 'would_apply' };
      return {
        outcome: 'unresolved',
        reason: 'sole_owner',
        contactOrganizationIds: organizations,
      };
    }
    case 'actor_is_target':
    case 'actor_invalid':
      return { outcome: 'unresolved', reason: result.kind };
  }
}
