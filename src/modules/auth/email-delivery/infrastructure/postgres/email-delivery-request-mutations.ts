import {
  EMAIL_DELIVERY_KINDS,
  type EmailDeliveryCancelReason,
  type EmailDeliveryErrorCode,
  type EmailDeliveryRequestRecord,
  type EmailDeliveryTransaction,
  type SettleStaleEmailDeliveryRequestsInput,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { EmailDispatchAttemptOutcomePort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import {
  emailDeliveryStoreError,
  toKnownRecords,
  toRecord,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-request-records';
import { SETTLE_STALE_EMAIL_DELIVERY_REQUESTS_SQL } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-stale-settlement';
import {
  type AuthSqlClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import {
  type JavaScriptValue,
  postgresError,
} from '@/modules/persistence/persistence.module';
import { and } from '@prisma/orm-postgres/orm-client';
import { EMAIL_DELIVERY_REQUEST_ROW_CODECS } from './email-delivery-request-row-codecs';
import { emailDeliveryTransactionClient } from './email-delivery-transaction';

/**
 * A request that spent its last attempt but whose outcome was never written:
 * the process exited, or the transition after the provider call could not
 * commit. The claim predicate excludes it because `attempts` reached the cap,
 * so nothing else would ever move it, and it would keep its ciphertext and
 * never report. This gives up such a row without a fourth provider call.
 *
 * It takes no lease: recovery may give up an exhausted request only after its
 * dispatch protection lapses. A provider outcome can still arrive later; this
 * is bounded recovery, not proof that the provider rejected the request.
 *
 * It does not ask for prior error evidence. A process that dies after each of
 * the three reservations leaves `last_error_code` NULL, and that row is exactly
 * as stuck as one whose third outcome failed to commit.
 */
const FAIL_EXHAUSTED_SQL = `
  UPDATE email_delivery_requests
  SET status = 'failed', last_attempt_at = COALESCE(last_attempt_at, $1),
      last_error_code = 'outcome_unknown', payload_ciphertext = NULL,
      outcome_unknown_reason = CASE
        WHEN refund_intent IS NULL THEN NULL
        ELSE 'lease_expired_exhausted'
      END,
      completed_at = $1, lease_owner = NULL, lease_expires_at = NULL,
      organization_id = NULL, inviter_id = NULL
  WHERE status = 'queued'
    AND kind = ANY($2::text[])
    AND attempts >= 3 AND provider_message_id IS NULL
    AND (lease_expires_at IS NULL OR lease_expires_at <= $1)
  RETURNING id, kind, status,
            payload_ciphertext AS "payloadCiphertext", attempts,
            last_attempt_at AS "lastAttemptAt",
            last_error_code AS "lastErrorCode",
            cancel_reason AS "cancelReason",
            created_at AS "createdAt", completed_at AS "completedAt",
            provider_message_id AS "providerMessageId",
            outcome_unknown_reason AS "outcomeUnknownReason"
`;
const FAILED_REQUEST_CODECS = {
  ...EMAIL_DELIVERY_REQUEST_ROW_CODECS,
  completedAt: 'pg/timestamptz-date@1',
  outcomeUnknownReason: { codecId: 'pg/text@1', nullable: true },
} as const;
const SETTLED_REQUEST_CODECS = {
  ...EMAIL_DELIVERY_REQUEST_ROW_CODECS,
  completedAt: 'pg/timestamptz-date@1',
} as const;

export class EmailDeliveryRequestMutations {
  async replaceQueuedPayloads(
    transaction: EmailDeliveryTransaction,
    input: {
      readonly replacements: readonly {
        readonly id: string;
        readonly payloadCiphertext: string;
      }[];
    },
  ): Promise<void> {
    if (input.replacements.length === 0) return;
    const client = emailDeliveryTransactionClient(transaction);
    for (const replacement of input.replacements) {
      const updated = await client.orm.public.EmailDeliveryRequest.where((f) =>
        and(
          f.id.eq(replacement.id),
          f.status.eq('queued'),
          f.leaseOwner.eq(null),
        ),
      ).updateAndCount({
        payloadCiphertext: replacement.payloadCiphertext,
      });
      if (updated !== 1) {
        throw emailDeliveryStoreError(
          'Email delivery request is not in a queued state',
        );
      }
    }
  }

  async cancelQueued(
    transaction: EmailDeliveryTransaction,
    input: {
      ids: readonly string[];
      reason: EmailDeliveryCancelReason;
      cancelledAt: Date;
    },
  ): Promise<void> {
    if (input.ids.length === 0) return;
    const client = emailDeliveryTransactionClient(transaction);
    await client.orm.public.EmailDeliveryRequest.where((f) =>
      and(
        f.id.in([...input.ids]),
        f.status.eq('queued'),
        f.leaseOwner.eq(null),
      ),
    ).updateAndCount({
      status: 'cancelled',
      cancelReason: input.reason,
      payloadCiphertext: null,
      completedAt: input.cancelledAt,
    });
  }

  async recordFailedAttempt(
    client: AuthSqlClient,
    input: {
      id: string;
      attemptedAt: Date;
      errorCode: EmailDeliveryErrorCode;
      owner: string;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    // A failed attempt releases the lease, because the row stays queued and
    // its retry delay becomes the only thing that decides when it is claimable
    // again. Holding a lease until it expired would add the lease length to
    // every retry delay. The attempt itself was already counted.
    return this.apply(client, input.id, async () =>
      client.orm.public.EmailDeliveryRequest.where({
        id: input.id,
        status: 'queued',
        leaseOwner: input.owner,
      }).updateAndCount({
        lastAttemptAt: input.attemptedAt,
        lastErrorCode: input.errorCode,
        leaseOwner: null,
        leaseExpiresAt: null,
      }),
    );
  }

  async markProviderAccepted(
    client: AuthSqlClient,
    input: {
      id: string;
      attemptedAt: Date;
      owner: string;
      providerMessageId?: string;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.apply(client, input.id, async () =>
      client.orm.public.EmailDeliveryRequest.where({
        id: input.id,
        status: 'queued',
        leaseOwner: input.owner,
      }).updateAndCount({
        status: 'provider_accepted',
        lastAttemptAt: input.attemptedAt,
        // An absent ID is not evidence that no ID exists: an earlier attempt
        // may have staged one, and erasing it would break webhook correlation
        // for a request the provider already accepted (ADR-0223, #2339).
        ...(input.providerMessageId === undefined
          ? {}
          : { providerMessageId: input.providerMessageId }),
        payloadCiphertext: null,
        organizationId: null,
        inviterId: null,
        completedAt: input.attemptedAt,
        leaseOwner: null,
        leaseExpiresAt: null,
      }),
    );
  }

  async markFailed(
    client: AuthSqlClient,
    input: Parameters<EmailDispatchAttemptOutcomePort['markFailed']>[0] & {
      readonly failedAt: Date;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.apply(client, input.id, async () =>
      client.orm.public.EmailDeliveryRequest.where({
        id: input.id,
        status: 'queued',
        leaseOwner: input.owner,
      }).updateAndCount({
        status: 'failed',
        lastAttemptAt: input.failedAt,
        lastErrorCode: input.errorCode,
        outcomeUnknownReason: input.outcomeUnknownReason ?? null,
        payloadCiphertext: null,
        organizationId: null,
        inviterId: null,
        completedAt: input.failedAt,
        leaseOwner: null,
        leaseExpiresAt: null,
      }),
    );
  }

  async failExhausted(
    client: AuthSqlClient,
    input: { at: Date },
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    const rows = await authQueryRows(
      client,
      FAIL_EXHAUSTED_SQL,
      [input.at, EMAIL_DELIVERY_KINDS],
      FAILED_REQUEST_CODECS,
    );
    return toKnownRecords(rows);
  }

  async markCancelled(
    client: AuthSqlClient,
    input: {
      id: string;
      cancelledAt: Date;
      reason: EmailDeliveryCancelReason;
      owner: string;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.apply(client, input.id, async () =>
      client.orm.public.EmailDeliveryRequest.where({
        id: input.id,
        status: 'queued',
        leaseOwner: input.owner,
      }).updateAndCount({
        status: 'cancelled',
        cancelReason: input.reason,
        payloadCiphertext: null,
        organizationId: null,
        inviterId: null,
        completedAt: input.cancelledAt,
        leaseOwner: null,
        leaseExpiresAt: null,
      }),
    );
  }

  async releaseDeferred(
    client: AuthSqlClient,
    input: { id: string; owner: string; retryAt: Date },
  ): Promise<EmailDeliveryRequestRecord> {
    // Releases a claim this instance cannot finish and records nothing else:
    // no attempt, no attempt time, no terminal state. The lease time moves to
    // the retry time rather than being cleared, because the claim treats a
    // lease in the future as held, so the row stays out of every batch until
    // then instead of coming straight back on the next pass. Stale
    // cancellation does not: an ownerless row is cancellable at any time.
    return this.apply(client, input.id, async () =>
      client.orm.public.EmailDeliveryRequest.where({
        id: input.id,
        status: 'queued',
        leaseOwner: input.owner,
      }).updateAndCount({ leaseOwner: null, leaseExpiresAt: input.retryAt }),
    );
  }

  async settleStale(
    client: AuthSqlClient,
    input: SettleStaleEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    const rows = await authQueryRows(
      client,
      SETTLE_STALE_EMAIL_DELIVERY_REQUESTS_SQL,
      [input.at, input.createdAtOrBefore, input.kinds],
      SETTLED_REQUEST_CODECS,
    );
    return toKnownRecords(rows);
  }

  async markFailureReported(
    client: AuthSqlClient,
    input: { id: string; claim: Date; reportedAt: Date },
  ): Promise<EmailDeliveryRequestRecord> {
    // Written only after the signal was emitted, and it takes the lease with
    // it, so a reported row is never claimed again. It requires the row to
    // still be `failed`, which a terminal state can never leave, and the
    // lease to still be this claim's: a reporter whose lease lapsed and was
    // claimed again matches nothing (#989).
    return this.apply(client, input.id, async () =>
      client.orm.public.EmailDeliveryRequest.where({
        id: input.id,
        status: 'failed',
        failureNotifyLeaseExpiresAt: input.claim,
      }).updateAndCount({
        failureReportedAt: input.reportedAt,
        failureNotifyLeaseExpiresAt: null,
      }),
    );
  }

  async releaseFailureNotification(
    client: AuthSqlClient,
    input: { id: string; claim: Date },
  ): Promise<EmailDeliveryRequestRecord> {
    // Gives up a claim without emitting, so a callback that threw does not
    // lock the row out until the lease lapses. Only the current claim can.
    return this.apply(client, input.id, async () =>
      client.orm.public.EmailDeliveryRequest.where({
        id: input.id,
        status: 'failed',
        failureReportedAt: null,
        failureNotifyLeaseExpiresAt: input.claim,
      }).updateAndCount({ failureNotifyLeaseExpiresAt: null }),
    );
  }

  private async apply(
    client: AuthSqlClient,
    id: string,
    update: () => Promise<number>,
  ): Promise<EmailDeliveryRequestRecord> {
    const updated = await update().catch(async (error) =>
      Promise.reject(postgresError(error as JavaScriptValue)),
    );
    if (updated === 0) {
      throw emailDeliveryStoreError(
        'Email delivery request is not in a queued state',
      );
    }
    const row = await client.orm.public.EmailDeliveryRequest.where({
      id,
    }).first();
    if (row === null)
      throw emailDeliveryStoreError('Email delivery request is unavailable');
    return toRecord(row);
  }
}
