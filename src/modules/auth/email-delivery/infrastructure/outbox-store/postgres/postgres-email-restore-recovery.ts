import { isRecord } from '@/common/is-record';
import {
  type EmailRestoreCancelReason,
  type RestoredEmailDeliveryRow,
  classifyRestoredEmailOutbox,
} from '@/modules/auth/email-delivery/application/outbox/email-restore-recovery';
import { EMAIL_DELIVERY_KINDS } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  type EmailRestoreRecoveryCancelledRow,
  type EmailRestoreRecoveryInput,
  type EmailRestoreRecoveryResult,
  type EmailRestoreRecoveryStore,
} from '@/modules/auth/email-delivery/application/ports/email-restore-recovery.port';
import { emailDeliveryStoreError } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-request-records';
import {
  dateValue,
  nullableStringValue,
  oneOf,
  stringValue,
} from '@/modules/auth/shared/infrastructure/auth-row';
import {
  type AuthRepositoryClient,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';

const LOCK_QUEUED_ROWS_SQL = `
  SELECT id, kind, created_at AS "createdAt",
         provider_message_id AS "providerMessageId",
         payload_ciphertext AS "payloadCiphertext"
  FROM email_delivery_requests
  WHERE status = 'queued'
  ORDER BY created_at, id
  FOR UPDATE
`;

function toRestoredRow(value: unknown): RestoredEmailDeliveryRow {
  if (!isRecord(value)) {
    throw emailDeliveryStoreError('Email delivery request is invalid');
  }
  const id = stringValue(value, 'id');
  const kind = oneOf(value, 'kind', EMAIL_DELIVERY_KINDS);
  const createdAt = dateValue(value, 'createdAt');
  const providerMessageId = nullableStringValue(value, 'providerMessageId');
  const payloadCiphertext = nullableStringValue(value, 'payloadCiphertext');
  if (
    id === undefined ||
    kind === undefined ||
    createdAt === undefined ||
    providerMessageId === undefined ||
    payloadCiphertext === undefined
  ) {
    throw emailDeliveryStoreError('Email delivery request is invalid');
  }
  return { id, kind, createdAt, providerMessageId, payloadCiphertext };
}

function countAction(
  decisions: ReturnType<typeof classifyRestoredEmailOutbox>['decisions'],
  action: string,
): number {
  return decisions.filter((decision) => decision.action === action).length;
}

/**
 * Resolves the restored outbox before dispatch resumes (ADR-0264, #2439): the
 * queued rows are locked, classified from the caller's clock and keyring, and
 * every cancellation commits in the same transaction. Restored leases are
 * ignored because every writer is stopped; a missing payload key blocks the
 * apply before anything is written.
 */
export class PostgresEmailRestoreRecoveryStore
  implements EmailRestoreRecoveryStore
{
  constructor(
    private readonly client: AuthRepositoryClient & {
      readonly close?: () => Promise<void>;
    },
  ) {}

  async recover(
    input: EmailRestoreRecoveryInput,
  ): Promise<EmailRestoreRecoveryResult> {
    return authTransaction(this.client, async (transaction) => {
      const rawRows = await authQueryRows(
        transaction,
        LOCK_QUEUED_ROWS_SQL,
        [],
        {
          id: 'pg/text@1',
          kind: 'pg/text@1',
          createdAt: 'pg/timestamptz-date@1',
          providerMessageId: { codecId: 'pg/text@1', nullable: true },
          payloadCiphertext: { codecId: 'pg/text@1', nullable: true },
        },
      );
      const rows = rawRows.map(toRestoredRow);
      const plan = classifyRestoredEmailOutbox({
        rows,
        fenceTime: input.fenceTime,
        restorePoint: input.restorePoint,
        now: input.now,
        retainedKeyVersions: input.retainedKeyVersions,
        discardMissingKey: input.discardMissingKey,
      });
      const blocked =
        input.apply &&
        !input.discardMissingKey &&
        plan.missingKeyVersions.length > 0;
      const cancellations: EmailRestoreRecoveryCancelledRow[] = [];
      const byReason = new Map<EmailRestoreCancelReason, string[]>();
      for (const decision of plan.decisions) {
        if (decision.action !== 'cancel') continue;
        cancellations.push({
          id: decision.id,
          kind: decision.kind,
          reason: decision.reason,
        });
        const ids = byReason.get(decision.reason) ?? [];
        ids.push(decision.id);
        byReason.set(decision.reason, ids);
      }
      if (input.apply && !blocked && cancellations.length > 0) {
        for (const [reason, ids] of byReason) {
          await transaction.orm.public.EmailDeliveryRequest.where(
            (f, { fns }) => fns.and(f.id.in(ids), f.status.eq('queued')),
          ).updateAndCount({
            status: 'cancelled',
            cancelReason: reason,
            payloadCiphertext: null,
            organizationId: null,
            inviterId: null,
            completedAt: input.now,
            leaseOwner: null,
            leaseExpiresAt: null,
          });
        }
      }
      return {
        queued: rows.length,
        leftFenced: countAction(plan.decisions, 'left_fenced'),
        leftAccepted: countAction(plan.decisions, 'left_accepted'),
        leftQueued: countAction(plan.decisions, 'left_queued'),
        blockedMissingKey: countAction(plan.decisions, 'blocked_missing_key'),
        missingKeyVersions: plan.missingKeyVersions,
        cancellations,
        written: input.apply && !blocked && cancellations.length > 0,
        blocked,
      };
    });
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
