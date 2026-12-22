import process from 'node:process';

import { createOperatorAuthClient } from '@/cli/clients/operator/operator-auth-client';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { internalError } from '@/common/errors/app-error';
import {
  type EmailRestoreRecoveryResult,
  type EmailRestoreRecoveryStore,
  createOperatorEmailRestoreRecovery,
  emailRestoreSafeUntil,
} from '@/modules/auth/public/email-outbox';
import { requireHeldFence, requireRestoreFenceTime } from './restore-fence';
import { restorePoint } from './restore-point';

export interface EmailRestoreRecoverCliInput {
  readonly databaseUrl: string;
  readonly actor: string;
  readonly restorePoint: string;
  readonly apply: boolean;
  readonly discardMissingKey: boolean;
  readonly store?: EmailRestoreRecoveryStore;
  readonly retainedKeyVersions?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

function requireActor(actor: string | undefined): string {
  const trimmed = actor?.trim() ?? '';
  if (trimmed.length === 0) {
    throw internalError('--actor is required for email:restore-recover');
  }
  return trimmed;
}

async function withStore<T>(
  input: EmailRestoreRecoverCliInput,
  run: (
    store: EmailRestoreRecoveryStore,
    retainedKeyVersions: readonly string[],
  ) => Promise<T>,
): Promise<T> {
  let store: EmailRestoreRecoveryStore;
  let retainedKeyVersions: readonly string[];
  if (input.store !== undefined) {
    store = input.store;
    retainedKeyVersions = input.retainedKeyVersions ?? [];
  } else {
    const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
    retainedKeyVersions =
      input.retainedKeyVersions ?? Object.keys(secrets.keys);
    store = createOperatorEmailRestoreRecovery(
      await createOperatorAuthClient(input.databaseUrl, 'runtime'),
    );
  }
  const { result } = await runOperatorCommand(store, undefined, async () =>
    run(store, retainedKeyVersions),
  );
  return result;
}

/**
 * Resolves the restored email outbox before dispatch resumes (ADR-0264,
 * #2439). Both modes require the held restore fence and the Restore point on
 * its marker; a dry run only reports, and `--apply true` writes every
 * cancellation in one transaction. A missing payload key blocks the apply
 * unless `--discard-missing-key true` cancels those rows and erases their
 * ciphertext.
 */
export async function runEmailRestoreRecoverCommand(
  input: EmailRestoreRecoverCliInput,
): Promise<EmailRestoreRecoveryResult> {
  const emit = input.emit ?? console.log;
  const now = input.now ?? (() => new Date());
  const actor = requireActor(input.actor);
  const point = new Date(restorePoint(input.restorePoint));
  const marker = requireHeldFence(
    input.env ?? process.env,
    point.toISOString(),
    {
      mismatchMessage: '--restore-point does not match the restore fence',
    },
  );
  const fenceTime = requireRestoreFenceTime(marker);
  const at = now();
  const apply = input.apply;
  return withStore(input, async (store, retainedKeyVersions) => {
    const result = await store.recover({
      restorePoint: point,
      fenceTime,
      now: at,
      apply,
      discardMissingKey: input.discardMissingKey,
      retainedKeyVersions,
    });
    // Emitted before cleanup: a close failure after the transaction commits
    // must not hide which rows were cancelled.
    emit(
      JSON.stringify({
        event: 'email_restore_recover',
        mode: apply ? 'apply' : 'dry_run',
        actor,
        restore_point: point.toISOString(),
        safe_until: emailRestoreSafeUntil(point).toISOString(),
        queued: result.queued,
        left_fenced: result.leftFenced,
        left_accepted: result.leftAccepted,
        left_queued: result.leftQueued,
        blocked_missing_key: result.blockedMissingKey,
        missing_key_versions: [...result.missingKeyVersions],
        cancelled: result.written ? result.cancellations.length : 0,
        planned_cancellations: result.cancellations.length,
        cancellations: result.cancellations.map(({ id, kind, reason }) => ({
          id,
          kind,
          reason,
        })),
        written: result.written,
        blocked: result.blocked,
      }),
    );
    if (result.blocked) {
      throw internalError(
        `email:restore-recover blocked: missing payload key version(s) ${result.missingKeyVersions.join(', ')}; restore the key and rerun, or pass --discard-missing-key true`,
      );
    }
    return result;
  });
}
