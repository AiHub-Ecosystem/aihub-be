import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  EMAIL_DELIVERY_KINDS,
  type EmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import {
  type ClaimEmailDeliveryRequestsInput,
  type ClaimedFailureReport,
  EMAIL_DELIVERY_REQUEST_STATUSES,
  type EmailDeliveryCancelReason,
  type EmailDeliveryDispatchState,
  type EmailDeliveryErrorCode,
  type EmailDeliveryRequestRecord,
  type EmailOutboxWalSlotHealth,
  type EmailRefundUnknownReason,
  type ReleaseUnspentEmailAttemptInput,
  type SettleStaleEmailDeliveryRequestsInput,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type {
  EmailAttemptReservation,
  EmailDispatchAttemptOutcomePort,
  EmailDispatchClaimPort,
  EmailDispatchFailureReportPort,
  EmailDispatchSweepPort,
  EmailDispatchWalReadPort,
  PersistedEmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import {
  EMAIL_KIND_PRIORITY_SQL,
  type claimEmailDeliveryRequests,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-claim';
import { readEmailRefundUnresolvedAge } from '@/modules/auth/email-delivery/infrastructure/outbox-store/refund-outcomes/postgres-email-refund-outcomes';
import {
  type EmailDeliveryBacklogRow,
  PostgresEmailDeliveryRequestRepository,
} from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import { authQueryRows } from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import type { Prisma } from '@prisma-client/client';
import { readEmailOutboxCancellationTimestamps } from './postgres-email-outbox-cancellation-metrics';
import { readEmailOutboxWalSlotHealth } from './postgres-email-outbox-wal-slot-health';

/**
 * WAL reconciliation candidates: kind priority, then invitation fair share,
 * then FIFO. Invitations take turns by Organization and by inviter, ranked over
 * the rows the consumer does not hold yet, so one Organization's backlog cannot
 * fill the routine positions ahead of another's (#2005). The claim still
 * applies ADR-0117's per-batch share to whatever is admitted.
 */
const QUEUED_IDS_SQL = `
  SELECT id FROM email_delivery_requests
  WHERE status = 'queued' AND kind = ANY($1::text[])
    AND NOT (id = ANY($2::text[]))
  ORDER BY ${EMAIL_KIND_PRIORITY_SQL},
    CASE WHEN kind = 'organization_invite_email' THEN GREATEST(
      row_number() OVER (
        PARTITION BY kind, organization_id ORDER BY created_at, id
      ),
      row_number() OVER (PARTITION BY kind, inviter_id ORDER BY created_at, id)
    ) ELSE 1 END,
    created_at, id
  LIMIT $3`;

function toDispatchState(row: {
  readonly status: string;
  readonly attempts: number;
  readonly lastAttemptAt: Date | null;
  readonly leaseExpiresAt: Date | null;
}): EmailDeliveryDispatchState {
  const status = EMAIL_DELIVERY_REQUEST_STATUSES.find(
    (known) => known === row.status,
  );
  if (status === undefined) {
    throw new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Email delivery request status is invalid',
      retryable: false,
    });
  }
  return {
    status,
    attempts: row.attempts,
    lastAttemptAt: row.lastAttemptAt,
    leaseExpiresAt: row.leaseExpiresAt,
  };
}

/**
 * Claims run in a short transaction; dispatch runs outside it, so no database
 * connection is held while a provider call is in flight.
 */
export class PostgresEmailDispatchStore
  implements
    EmailDispatchClaimPort,
    EmailDispatchAttemptOutcomePort,
    EmailDispatchSweepPort,
    EmailDispatchFailureReportPort,
    EmailDispatchWalReadPort
{
  constructor(
    private readonly client: Parameters<typeof claimEmailDeliveryRequests>[0],
    private readonly requests = new PostgresEmailDeliveryRequestRepository(),
    private readonly walSlotName = 'aihub_email_delivery',
  ) {}

  /**
   * The store the outbox scheduler and poller share: built with the loaded
   * Email Outbox keyring so the held-listing check can answer. Both the
   * Nest factory and its wiring spec call this one function, so neither can
   * drift from the other's keyring.
   */
  static withKeyring(
    client: Parameters<typeof claimEmailDeliveryRequests>[0],
    secrets: EmailOutboxRuntimeSecrets,
    walSlotName?: string,
  ): PostgresEmailDispatchStore {
    return new PostgresEmailDispatchStore(
      client,
      new PostgresEmailDeliveryRequestRepository(secrets),
      walSlotName,
    );
  }

  async claim(
    input: ClaimEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    return this.requests.claim(this.client, input);
  }

  async readDispatchState(
    id: string,
  ): Promise<EmailDeliveryDispatchState | null> {
    const row = await this.client.emailDeliveryRequest.findUnique({
      where: { id },
      select: {
        status: true,
        attempts: true,
        lastAttemptAt: true,
        leaseExpiresAt: true,
      },
    });
    return row === null ? null : toDispatchState(row);
  }

  async readDispatchStates(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, EmailDeliveryDispatchState>> {
    const rows = await this.client.emailDeliveryRequest.findMany({
      where: { id: { in: [...ids] } },
      select: {
        id: true,
        status: true,
        attempts: true,
        lastAttemptAt: true,
        leaseExpiresAt: true,
      },
    });
    return new Map(
      rows.map(({ id, ...state }) => [id, toDispatchState(state)]),
    );
  }

  async readKinds(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, PersistedEmailDeliveryKind>> {
    const rows = await this.client.emailDeliveryRequest.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, kind: true },
    });
    return new Map(rows.map(({ id, kind }) => [id, kind]));
  }

  async queuedIds(input: {
    readonly kinds: readonly EmailDeliveryKind[];
    readonly excludeIds: readonly string[];
    readonly limit: number;
  }): Promise<readonly string[]> {
    const rows = await authQueryRows<{ id: string }>(
      this.client,
      QUEUED_IDS_SQL,
      [input.kinds, input.excludeIds, input.limit],
    );
    return rows.map(({ id }) => id);
  }

  async readWalSlotHealth(): Promise<EmailOutboxWalSlotHealth | null> {
    return readEmailOutboxWalSlotHealth(this.client, this.walSlotName);
  }

  async readWalConfirmedLsn(): Promise<string | null> {
    const rows = await authQueryRows<{ confirmed_flush_lsn: string | null }>(
      this.client,
      `SELECT confirmed_flush_lsn::text AS confirmed_flush_lsn
       FROM pg_replication_slots
       WHERE slot_name = $1 AND slot_type = 'logical'`,
      [this.walSlotName],
    );
    return rows[0]?.confirmed_flush_lsn ?? null;
  }

  async recordFirstProviderHandoff(input: {
    readonly id: string;
    readonly owner: string;
    readonly handedOffAt: Date;
    readonly providerMessageId: string | undefined;
  }): Promise<boolean> {
    const result = await this.client.emailDeliveryRequest.updateMany({
      where: {
        id: input.id,
        status: 'queued',
        leaseOwner: input.owner,
        firstProviderHandoffAt: null,
      },
      data: {
        firstProviderHandoffAt: input.handedOffAt,
        ...(input.providerMessageId === undefined
          ? {}
          : { providerMessageId: input.providerMessageId }),
      },
    });
    if (result.count === 1) return true;
    if (input.providerMessageId !== undefined) {
      // An earlier handoff already recorded the timestamp without an ID
      // (#2339): stage this accepted retry's ID, preserving the original
      // timestamp and never replacing a different staged ID.
      await this.client.emailDeliveryRequest.updateMany({
        where: {
          id: input.id,
          status: 'queued',
          leaseOwner: input.owner,
          providerMessageId: null,
        },
        data: { providerMessageId: input.providerMessageId },
      });
    }
    return false;
  }

  async markProviderAccepted(input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly owner: string;
    readonly providerMessageId?: string;
  }): Promise<void> {
    await this.requests.markProviderAccepted(this.client, input);
  }

  async markFailed(input: {
    readonly id: string;
    readonly failedAt: Date;
    readonly errorCode: EmailDeliveryErrorCode;
    readonly outcomeUnknownReason?: EmailRefundUnknownReason;
    readonly owner: string;
  }): Promise<void> {
    await this.requests.markFailed(this.client, input);
  }

  async failExhausted(input: {
    readonly at: Date;
  }): Promise<readonly EmailDeliveryRequestRecord[]> {
    return this.requests.failExhausted(this.client, input);
  }

  async markCancelled(input: {
    readonly id: string;
    readonly cancelledAt: Date;
    readonly reason: EmailDeliveryCancelReason;
    readonly owner: string;
  }): Promise<void> {
    await this.requests.markCancelled(this.client, input);
  }

  async recordFailedAttempt(input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly errorCode: EmailDeliveryErrorCode;
    readonly owner: string;
  }): Promise<void> {
    await this.requests.recordFailedAttempt(this.client, input);
  }

  async reserveAttempt(input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly leaseExpiresAt: Date;
    readonly owner: string;
    readonly recipient: string;
  }): Promise<EmailAttemptReservation> {
    return this.requests.reserveAttempt(this.client, input);
  }

  async hasUnavailableUndeliverableListing(): Promise<boolean> {
    // A store built without secrets (queue-age and WAL reads) cannot answer
    // this question: "no keyring" must never read as "no loaded keys", which
    // would report every active listing as held. The repository throws so the
    // gauge keeps its last value and the poller fails closed instead of sending.
    return this.requests.hasUnavailableUndeliverableListing(this.client);
  }

  async releaseUnspentAttempt(
    input: ReleaseUnspentEmailAttemptInput,
  ): Promise<'committed' | 'unresolved' | 'refused' | void> {
    const intent: Prisma.InputJsonObject = {
      owner: input.owner,
      reservationGeneration: input.reservationGeneration ?? 0,
      previousAttempts: input.previousAttempts,
      previousAttemptAt: input.previousAttemptAt?.toISOString() ?? null,
      retryAt: input.retryAt.toISOString(),
      reason: input.reason ?? 'unknown',
    };
    const where = {
      id: input.id,
      status: 'queued',
      leaseOwner: input.owner,
      attempts: input.previousAttempts + 1,
      reservationGeneration: input.reservationGeneration ?? 0,
    } as const;
    try {
      await this.client.emailDeliveryRequest.updateMany({
        where,
        data: { refundIntent: intent },
      });
    } catch (error) {
      const state = await this.unspentAttemptState(input);
      if (state === 'committed' || state === 'refused') return state;
      if (state === 'unresolved') return 'unresolved';
      throw error;
    }
    const refunded = await this.client.emailDeliveryRequest.updateMany({
      where: { ...where, refundIntent: { equals: intent } },
      data: {
        attempts: input.previousAttempts,
        lastAttemptAt: input.previousAttemptAt,
        leaseOwner: null,
        leaseExpiresAt: input.retryAt,
        refundCommittedAt: new Date(),
      },
    });
    if (refunded.count > 0) return 'committed';
    const state = await this.unspentAttemptState(input);
    if (state === 'committed' || state === 'refused') return state;
    if (state === 'unresolved') return 'unresolved';
    throw new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Email delivery request is not in a queued state',
      retryable: false,
    });
  }

  async recoverPendingRefunds(): Promise<void> {
    await this.client.$executeRawUnsafe(`
      UPDATE email_delivery_requests
      SET attempts = (refund_intent->>'previousAttempts')::integer,
          last_attempt_at = NULLIF(refund_intent->>'previousAttemptAt', '')::timestamptz,
          lease_owner = NULL,
          lease_expires_at = (refund_intent->>'retryAt')::timestamptz,
          refund_committed_at = now()
      WHERE status = 'queued'
        AND refund_intent IS NOT NULL
        AND refund_committed_at IS NULL
        AND attempts = (refund_intent->>'previousAttempts')::integer + 1
        AND reservation_generation =
          COALESCE((refund_intent->>'reservationGeneration')::integer, 0)
    `);
  }

  /**
   * Whether a refund still has anything to do, read after the fenced update
   * could not show it. `released`: an earlier attempt of this refund committed.
   * `not_ours`: the row is gone, terminal, or held by another claimant, so there
   * is nothing this worker may refund; treating that as a failure would keep the
   * refund pending forever and stop this poller claiming any mail (#1033).
   * `still_owed`: the row is queued and still this worker's, so the refund is
   * genuinely outstanding. A failed read throws, which keeps it pending.
   */
  private async unspentAttemptState(
    input: ReleaseUnspentEmailAttemptInput,
  ): Promise<'committed' | 'refused' | 'unresolved' | 'still_ours'> {
    const row = await this.client.emailDeliveryRequest.findUnique({
      where: { id: input.id },
      select: {
        status: true,
        attempts: true,
        lastAttemptAt: true,
        leaseExpiresAt: true,
        leaseOwner: true,
        reservationGeneration: true,
        refundIntent: true,
        refundCommittedAt: true,
      },
    });
    const storedIntent = row?.refundIntent;
    const sameIntent =
      isRecord(storedIntent) &&
      storedIntent['owner'] === input.owner &&
      storedIntent['reservationGeneration'] ===
        (input.reservationGeneration ?? 0) &&
      storedIntent['previousAttempts'] === input.previousAttempts &&
      storedIntent['previousAttemptAt'] ===
        (input.previousAttemptAt?.toISOString() ?? null) &&
      storedIntent['retryAt'] === input.retryAt.toISOString() &&
      storedIntent['reason'] === (input.reason ?? 'unknown');
    if (sameIntent && row?.refundCommittedAt !== null) return 'committed';
    if (sameIntent && row?.leaseOwner === input.owner) return 'unresolved';
    if (
      row?.status === 'queued' &&
      row.leaseOwner === input.owner &&
      row.reservationGeneration === (input.reservationGeneration ?? 0)
    ) {
      return 'still_ours';
    }
    return 'refused';
  }

  async releaseDeferred(input: {
    readonly id: string;
    readonly owner: string;
    readonly retryAt: Date;
  }): Promise<void> {
    await this.requests.releaseDeferred(this.client, input);
  }

  async settleStale(
    input: SettleStaleEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    return this.requests.settleStale(this.client, input);
  }

  /** Not part of the dispatch port: only the backlog metrics read it. */
  async backlog(input: {
    readonly now: Date;
  }): Promise<readonly EmailDeliveryBacklogRow[]> {
    return this.requests.backlog(this.client, input);
  }

  /** Durable bounded cancellation samples for alerting. */
  async cancellationTimestamps(): ReturnType<
    typeof readEmailOutboxCancellationTimestamps
  > {
    return readEmailOutboxCancellationTimestamps(this.client);
  }

  async refundUnresolvedAge(input: { readonly now: Date }): ReturnType<
    typeof readEmailRefundUnresolvedAge
  > {
    return readEmailRefundUnresolvedAge(this.client, {
      ...input,
      kinds: EMAIL_DELIVERY_KINDS,
    });
  }

  async claimUnreportedFailures(input: {
    readonly limit: number;
    readonly now: Date;
    readonly leaseMs: number;
  }): Promise<readonly ClaimedFailureReport[]> {
    return this.requests.claimUnreportedFailures(this.client, input);
  }

  async markFailureReported(input: {
    readonly id: string;
    readonly claim: Date;
    readonly reportedAt: Date;
  }): Promise<void> {
    await this.requests.markFailureReported(this.client, input);
  }

  async releaseFailureNotification(input: {
    readonly id: string;
    readonly claim: Date;
  }): Promise<void> {
    await this.requests.releaseFailureNotification(this.client, input);
  }
}
