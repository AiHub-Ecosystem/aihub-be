import { internalError } from '@/common/errors/app-error';
import { createSecurityJournalAccountReplay } from '@/modules/auth/public/user-account-status';
import type { SecurityJournalEntry } from '@/modules/persistence/persistence.module';
import {
  type SecurityJournalActResult,
  runAccountAct,
} from './security-journal-reapply-acts';
import type {
  SecurityJournalPlanItem,
  SecurityJournalReapplyClient,
} from './security-journal-reapply-types';

type AccountReplay = ReturnType<typeof createSecurityJournalAccountReplay>;

function changed(userAccountId: string): SecurityJournalActResult {
  return { outcome: 'applied', contactUserAccountId: userAccountId };
}

function mapped(
  result: 'changed' | 'already_satisfied',
  userAccountId: string,
): SecurityJournalActResult {
  return result === 'changed'
    ? changed(userAccountId)
    : { outcome: 'already_satisfied' };
}

export async function replaySecurityJournalAccountAct(
  client: SecurityJournalReapplyClient,
  item: SecurityJournalPlanItem,
  actorUserAccountId: string,
  apply: boolean,
  accountReplay: AccountReplay = createSecurityJournalAccountReplay(),
): Promise<SecurityJournalActResult> {
  const entry = item.record.entry;
  if (entry.organizationId !== undefined)
    throw internalError('account replay received an Organization entry');
  const userAccountId = entry.userAccountId;
  const credentialAct =
    entry.act === 'password.reset' ||
    entry.act === 'password.changed' ||
    entry.act === 'mfa.factor_enabled' ||
    entry.act === 'mfa.factor_removed';
  const unusablePasswordHash =
    apply && credentialAct
      ? await accountReplay.hashUnusablePassword()
      : undefined;
  const at = new Date();
  let account: Awaited<ReturnType<AccountReplay['lockAccount']>> = undefined;
  return await runAccountAct(
    client,
    item.record,
    apply,
    async (tx) => {
      if (account === undefined) return { outcome: 'absent' };
      if (credentialAct) {
        if (apply && unusablePasswordHash === undefined)
          throw internalError('replay password hash was not prepared');
        if (
          entry.act === 'mfa.factor_enabled' ||
          entry.act === 'mfa.factor_removed'
        )
          return mapped(
            await accountReplay.invalidateFactorAndPassword(tx, {
              userAccountId,
              ...(unusablePasswordHash === undefined
                ? {}
                : { passwordHash: unusablePasswordHash }),
              at,
            }),
            userAccountId,
          );
        return mapped(
          await accountReplay.invalidatePassword(tx, {
            userAccountId,
            ...(unusablePasswordHash === undefined
              ? {}
              : { passwordHash: unusablePasswordHash }),
            at,
          }),
          userAccountId,
        );
      }
      if (
        entry.act === 'mfa.recovery_code_consumed' ||
        entry.act === 'mfa.recovery_codes_regenerated'
      )
        return mapped(
          await accountReplay.consumeRecoveryCodes(tx, userAccountId, at),
          userAccountId,
        );
      if (entry.act === 'user.disabled') {
        const result = await accountReplay.disable(tx, {
          userId: userAccountId,
          username: account.username,
          status: account.status,
          actorId: actorUserAccountId,
          requestId: `restore_${item.record.id}`,
          occurredAt: at,
        });
        return result.kind === 'disabled'
          ? changed(userAccountId)
          : { outcome: 'already_satisfied' };
      }
      throw internalError(`account replay does not support ${entry.act}`);
    },
    async (tx) => {
      account = await accountReplay.lockAccount(tx, userAccountId);
    },
  );
}

export function isSecurityJournalAccountAct(
  entry: SecurityJournalEntry,
): boolean {
  return (
    entry.organizationId === undefined &&
    (entry.act === 'password.reset' ||
      entry.act === 'password.changed' ||
      entry.act === 'mfa.factor_enabled' ||
      entry.act === 'mfa.factor_removed' ||
      entry.act === 'mfa.recovery_code_consumed' ||
      entry.act === 'mfa.recovery_codes_regenerated' ||
      entry.act === 'user.disabled')
  );
}
