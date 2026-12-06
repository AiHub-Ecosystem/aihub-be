import { AppError, internalError } from '@/common/errors/app-error';
import {
  type ClaimEmailDeliveryRequestsInput,
  type ClaimedFailureReport,
  EMAIL_DELIVERY_REQUEST_STATUSES,
  type EmailDeliveryCancelReason,
  type EmailDeliveryDispatchState,
  type EmailDeliveryErrorCode,
  type EmailDeliveryRequestRecord,
  type EmailOutboxWalSlotHealth,
  type ReleaseUnspentEmailAttemptInput,
  type SettleStaleEmailDeliveryRequestsInput,
} from '@/modules/auth/email-delivery/application/email-delivery-request.types';
import type {
  EmailAttemptReservation,
  EmailDispatchAttemptOutcomePort,
  EmailDispatchClaimPort,
  EmailDispatchFailureReportPort,
  EmailDispatchSweepPort,
  EmailDispatchWalReadPort,
  PersistedEmailDeliveryKind,
} from '@/modules/auth/email-delivery/application/email-dispatch-store.port';
import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import {
  type EmailDeliveryBacklogRow,
  PostgresEmailDeliveryRequestRepository,
} from '@/modules/auth/email-delivery/infrastructure/postgres-email-delivery-request.repository';
import { authQueryRows } from '@/modules/auth/shared/infrastructure/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import {
  EMAIL_KIND_PRIORITY_SQL,
  type claimEmailDeliveryRequests,
} from './email-delivery-claim';
import { readEmailOutboxCancellationTimestamps } from './postgres-email-outbox-cancellation-metrics';
import { readEmailOutboxWalSlotHealth } from './postgres-email-outbox-wal-slot-health';
import { hasUnavailableUndeliverableListing } from './undeliverable-recipient-gate';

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
   * Nest factory and its wiring spec call this one function (#2307 review).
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

  claim(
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

  readWalSlotHealth(): Promise<EmailOutboxWalSlotHealth | null> {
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
    return result.count === 1;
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

  reserveAttempt(input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly owner: string;
    readonly recipient: string;
  }): Promise<EmailAttemptReservation> {
    return this.requests.reserveAttempt(this.client, input);
  }

  hasUnavailableUndeliverableListing(): Promise<boolean> {
    // A store built without secrets (queue-age and WAL reads) cannot answer
    // this question: "no keyring" must never read as "no loaded keys", which
    // would report every active listing as held. Throw so the gauge keeps
    // its last value and the poller fails closed instead of sending.
    const secrets = this.requests.emailOutboxSecrets;
    if (secrets === undefined) {
      throw internalError(
        'email outbox keyring is unavailable for the held-listing check',
      );
    }
    return hasUnavailableUndeliverableListing(this.client, secrets);
  }

  async releaseUnspentAttempt(
    input: ReleaseUnspentEmailAttemptInput,
  ): Promise<void> {
    let updated: { readonly count: number };
    try {
      updated = await this.client.emailDeliveryRequest.updateMany({
        where: {
          id: input.id,
          status: 'queued',
          leaseOwner: input.owner,
          attempts: { gt: 0 },
        },
        data: {
          attempts: { decrement: 1 },
          lastAttemptAt: input.previousAttemptAt,
          leaseOwner: null,
          leaseExpiresAt: input.retryAt,
        },
      });
    } catch (error) {
      if ((await this.unspentAttemptState(input)) !== 'still_owed') return;
      throw error;
    }
    if (updated.count > 0) return;
    if ((await this.unspentAttemptState(input)) !== 'still_owed') return;
    throw new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Email delivery request is not in a queued state',
      retryable: false,
    });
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
  ): Promise<'released' | 'not_ours' | 'still_owed'> {
    const row = await this.client.emailDeliveryRequest.findUnique({
      where: { id: input.id },
      select: {
        status: true,
        attempts: true,
        lastAttemptAt: true,
        leaseExpiresAt: true,
        leaseOwner: true,
      },
    });
    if (
      row?.status === 'queued' &&
      row.attempts === input.previousAttempts &&
      row.lastAttemptAt?.getTime() === input.previousAttemptAt?.getTime() &&
      row.leaseExpiresAt?.getTime() === input.retryAt.getTime()
    ) {
      return 'released';
    }
    return row?.status === 'queued' && row.leaseOwner === input.owner
      ? 'still_owed'
      : 'not_ours';
  }

  async releaseDeferred(input: {
    readonly id: string;
    readonly owner: string;
    readonly retryAt: Date;
  }): Promise<void> {
    await this.requests.releaseDeferred(this.client, input);
  }

  settleStale(
    input: SettleStaleEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    return this.requests.settleStale(this.client, input);
  }

  /** Not part of the dispatch port: only the backlog metrics read it. */
  backlog(input: {
    readonly now: Date;
  }): Promise<readonly EmailDeliveryBacklogRow[]> {
    return this.requests.backlog(this.client, input);
  }

  /** Durable bounded cancellation samples for alerting. */
  cancellationTimestamps(): ReturnType<
    typeof readEmailOutboxCancellationTimestamps
  > {
    return readEmailOutboxCancellationTimestamps(this.client);
  }

  claimUnreportedFailures(input: {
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
