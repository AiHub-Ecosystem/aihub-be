import { internalError } from '@/common/errors/app-error';
import { startEndUserErasureInTransaction } from '@/modules/privacy/infrastructure/end-user-erasure-start';
import {
  type SecurityJournalActResult,
  runOrganizationAct,
} from './security-journal-reapply-acts';
import type {
  SecurityJournalPayloadRecord,
  SecurityJournalReapplyClient,
} from './security-journal-reapply-types';

export async function replayEndUserErasureStarted(
  client: SecurityJournalReapplyClient,
  record: SecurityJournalPayloadRecord,
  actorUsername: string,
  apply: boolean,
): Promise<SecurityJournalActResult> {
  const entry = record.entry;
  if (entry.act !== 'customer_end_user.erasure_started')
    throw internalError('End-user erasure replay received another act');
  return await runOrganizationAct(
    client,
    record,
    apply,
    async (transaction) => {
      const organization = await transaction.orm.public.Organization.where({
        id: entry.organizationId,
      })
        .select('id')
        .first();
      if (organization === null) return { outcome: 'absent' };
      const result = await startEndUserErasureInTransaction(
        transaction,
        {
          organizationId: entry.organizationId,
          endUserId: entry.state.endUserId,
          requestedBy: actorUsername,
          reason: `Recreated from security journal entry ${record.id} recorded at ${record.recordedAt}`,
        },
        entry.state.operationId,
      );
      return { outcome: result.created ? 'applied' : 'already_satisfied' };
    },
  );
}
