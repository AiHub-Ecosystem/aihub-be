import {
  EMAIL_DELIVERY_KINDS,
  EMAIL_KIND_POLICIES,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import type {
  ClaimedFailureReport,
  EmailDeliveryCancelReason,
  EmailDeliveryErrorCode,
  EmailDeliveryKind,
  EmailDeliveryRequestRecord,
  EmailRefundOutcomeState,
  EmailRefundReason,
  ReleaseUnspentEmailAttemptInput,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type {
  EmailDispatchAttemptOutcomePort,
  EmailDispatchMaintenancePort,
} from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import type {
  EmailIdempotencyConflict,
  EmailProviderResponse,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { emailProviderRetryAfterMs } from '@/modules/auth/email-delivery/application/send-policy/email-provider-retry-after.policy';
import { invitationRecipientRetryAfterMs } from '@/modules/auth/email-delivery/application/send-policy/invitation-recipient-rate-limit';
import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';

export const MAX_DELIVERY_ATTEMPTS = 3;

export { MAX_CREDENTIAL_LIFETIME_MS } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';

export interface EmailDeliveryPollerMaintenanceOptions {
  readonly owner: string;
  readonly invitationEmailRateLimiter?: AuthRateLimiterPort;
  readonly onTerminalFailure?: (failure: {
    readonly id: string;
    readonly kind: EmailDeliveryKind;
    readonly errorCode: EmailDeliveryErrorCode;
  }) => void;
  readonly onProviderMessageIdParseError?: (
    kind: EmailDeliveryKind,
    reason: 'missing' | 'malformed',
  ) => void;
  readonly onUndeliverableKeyHeld?: () => void;
  readonly onRefundOutcome?: (outcome: {
    readonly kind: EmailDeliveryKind;
    readonly state: EmailRefundOutcomeState;
  }) => void;
}

/** Keeps queued-row cleanup and terminal reporting active during provider outages. */
export class EmailDeliveryPollerMaintenance {
  private readonly pendingUnspentAttempts = new Map<
    string,
    {
      readonly input: ReleaseUnspentEmailAttemptInput;
      readonly kind: EmailDeliveryKind;
    }
  >();
  /** One held signal per pass: a pass can hold many rows for the same reason. */
  private reportedHeld = false;

  constructor(
    private readonly store: EmailDispatchMaintenancePort,
    private readonly now: () => Date,
    private readonly options: EmailDeliveryPollerMaintenanceOptions,
    private readonly batchSize: number,
    private readonly leaseMs: number,
  ) {}

  /**
   * A conflict whose terminal write was rejected (#441): the provider may have
   * accepted the first handoff, so the request must be settled as failed before
   * it can be claimed and sent again.
   */
  private readonly pendingConflictFailures = new Map<
    string,
    {
      readonly input: Parameters<
        EmailDispatchAttemptOutcomePort['markFailed']
      >[0];
      /**
       * The write is fenced by this poller's lease on the row. Once that lease
       * can have lapsed, another poller may own the row and the write can
       * never match again, so settling it passes to whoever claims the row.
       */
      readonly relinquishAtMs: number;
    }
  >();

  /** Outcomes known to the provider but not yet durable: no claim until settled. */
  get hasPendingAttemptReleases(): boolean {
    return (
      this.pendingUnspentAttempts.size > 0 ||
      this.pendingConflictFailures.size > 0
    );
  }

  async deferInvitationAtRecipientLimit(
    request: EmailDeliveryRequestRecord,
    recipient: string,
    now: Date,
    fallbackMs: number,
  ): Promise<boolean> {
    if (request.kind !== 'organization_invite_email') return false;
    const retryAfterMs = await invitationRecipientRetryAfterMs(
      this.options.invitationEmailRateLimiter,
      recipient,
      fallbackMs,
    );
    if (retryAfterMs === undefined) return false;
    await this.store.releaseDeferred({
      id: request.id,
      owner: this.options.owner,
      retryAt: new Date(now.getTime() + retryAfterMs),
    });
    return true;
  }

  async defer(
    request: EmailDeliveryRequestRecord,
    now: Date,
    retryAfterMs: number,
  ): Promise<'deferred'> {
    await this.store.releaseDeferred({
      id: request.id,
      owner: this.options.owner,
      retryAt: new Date(now.getTime() + retryAfterMs),
    });
    return 'deferred';
  }

  /** Reports the first dispatch a pass holds for a missing key version. */
  reportUndeliverableKeyHeld(): void {
    if (this.reportedHeld) return;
    this.reportedHeld = true;
    this.options.onUndeliverableKeyHeld?.();
  }

  async failRequest(
    request: EmailDeliveryRequestRecord,
    failedAt: Date,
    errorCode: EmailDeliveryErrorCode,
  ): Promise<'failed'> {
    await this.store.markFailed({
      id: request.id,
      failedAt,
      errorCode,
      owner: this.options.owner,
    });
    return 'failed';
  }

  async recordProviderAccepted(
    request: EmailDeliveryRequestRecord,
    response: EmailProviderResponse,
    attemptedAt: Date,
  ): Promise<void> {
    try {
      if (response.providerMessageIdParseError !== undefined) {
        this.options.onProviderMessageIdParseError?.(
          request.kind,
          response.providerMessageIdParseError,
        );
      }
    } catch {
      // Telemetry must not prevent settling an accepted message.
    }
    await this.store.markProviderAccepted({
      id: request.id,
      attemptedAt,
      owner: this.options.owner,
      ...(response.providerMessageId === undefined
        ? {}
        : { providerMessageId: response.providerMessageId }),
    });
  }

  async reconcile(): Promise<{ cancelled: number; failed: number }> {
    this.reportedHeld = false;
    try {
      await this.store.recoverPendingRefunds?.();
    } catch {
      // Durable refund intent remains visible and is retried on the next pass.
    }
    // Settled first: a row whose conflict outcome lands is no longer queued, so
    // the stale sweep cannot cancel it and lose the outcome (#441).
    await this.retryPendingConflictFailures();
    const stale = await this.settleStaleRequests();
    for (const { id } of stale) {
      this.pendingUnspentAttempts.delete(id);
      this.pendingConflictFailures.delete(id);
    }
    await this.retryPendingUnspentAttempts();
    const failed = this.hasPendingAttemptReleases
      ? 0
      : await this.failExhaustedRequests();
    const cancelled = stale.filter((row) => row.status === 'cancelled').length;
    return { cancelled, failed: stale.length - cancelled + failed };
  }

  async reportUnreportedFailures(): Promise<void> {
    let pending: readonly ClaimedFailureReport[];
    try {
      pending = await this.store.claimUnreportedFailures({
        limit: this.batchSize,
        now: this.now(),
        leaseMs: this.leaseMs,
      });
    } catch {
      return;
    }
    for (const failure of pending) {
      if (failure.lastErrorCode === null) continue;
      try {
        this.options.onTerminalFailure?.({
          id: failure.id,
          kind: failure.kind,
          errorCode: failure.lastErrorCode,
        });
        await this.store.markFailureReported({
          id: failure.id,
          claim: failure.claim,
          reportedAt: this.now(),
        });
      } catch {
        // The signal may already be out: the next claim emits it again, which
        // is the at-least-once the runbook states (#989).
        await this.releaseNotification(failure);
      }
    }
  }

  async releaseUnspentAttempt(
    request: EmailDeliveryRequestRecord,
    retryAt: Date,
    reservationGeneration: number,
    reason: EmailRefundReason,
  ): Promise<'committed' | 'unresolved' | 'refused'> {
    const input = {
      id: request.id,
      owner: this.options.owner,
      previousAttempts: request.attempts,
      previousAttemptAt: request.lastAttemptAt,
      reservationGeneration,
      reason,
      retryAt,
    };
    this.options.onRefundOutcome?.({ kind: request.kind, state: 'classified' });
    this.pendingUnspentAttempts.set(request.id, {
      input,
      kind: request.kind,
    });
    const state =
      (await this.store.releaseUnspentAttempt(input)) ?? 'committed';
    this.pendingUnspentAttempts.delete(request.id);
    this.options.onRefundOutcome?.({ kind: request.kind, state });
    return state;
  }

  async recordFailure(
    request: EmailDeliveryRequestRecord,
    errorCode: EmailDeliveryErrorCode,
    now: Date,
  ): Promise<'retried' | 'failed'> {
    if (request.attempts + 1 >= MAX_DELIVERY_ATTEMPTS) {
      await this.store.markFailed({
        id: request.id,
        failedAt: now,
        errorCode,
        owner: this.options.owner,
      });
      return 'failed';
    }
    await this.store.recordFailedAttempt({
      id: request.id,
      attemptedAt: now,
      errorCode,
      owner: this.options.owner,
    });
    return 'retried';
  }

  /**
   * A reused provider key is never a definitive rejection (#441). `concurrent`
   * means the provider is still processing an earlier attempt under the key, so
   * its reserved attempt is refunded before deferral (#1390). `payload_changed`
   * means an earlier attempt under the key was stored by the provider with a
   * different payload, so that handoff may already have been delivered and the
   * re-rendered content is suppressed rather than sent again under a fresh
   * key, which would duplicate the delivered email. The terminal code
   * `payload_changed_suppressed` distinguishes that known suppression from
   * `outcome_unknown`, where no handoff outcome was ever recorded (#2405).
   * `unclassified` means the `409` body proved neither conflict, so the row
   * ends bounded as `outcome_unknown` with reason `unknown` rather than
   * asserting a payload change or assuming a safe concurrent retry.
   */
  async recordIdempotencyConflict(
    request: EmailDeliveryRequestRecord,
    conflict: EmailIdempotencyConflict,
    at: Date,
    retryAfter: string | undefined,
    reservationGeneration: number,
  ): Promise<'deferred' | 'failed'> {
    if (conflict === 'concurrent') {
      const retryAfterMs = Math.max(
        60_000,
        emailProviderRetryAfterMs(retryAfter, at),
      );
      await this.releaseUnspentAttempt(
        request,
        new Date(at.getTime() + retryAfterMs),
        reservationGeneration,
        'concurrent_idempotency_conflict',
      );
      return 'deferred';
    }
    const input =
      conflict === 'unclassified'
        ? ({
            id: request.id,
            failedAt: at,
            errorCode: 'outcome_unknown',
            outcomeUnknownReason: 'unknown',
            owner: this.options.owner,
          } as const)
        : ({
            id: request.id,
            failedAt: at,
            errorCode: 'payload_changed_suppressed',
            owner: this.options.owner,
          } as const);
    // Remembered until the write lands: a rejected write leaves the row queued,
    // and the next pass settles it before it can claim anything.
    this.pendingConflictFailures.set(request.id, {
      input,
      relinquishAtMs: at.getTime() + this.leaseMs,
    });
    await this.store.markFailed(input);
    this.pendingConflictFailures.delete(request.id);
    return 'failed';
  }

  async cancel(
    request: EmailDeliveryRequestRecord,
    reason: EmailDeliveryCancelReason,
    now: Date,
  ): Promise<'cancelled'> {
    await this.store.markCancelled({
      id: request.id,
      cancelledAt: now,
      reason,
      owner: this.options.owner,
    });
    return 'cancelled';
  }

  private async settleStaleRequests(): Promise<EmailDeliveryRequestRecord[]> {
    const now = this.now();
    const settled: EmailDeliveryRequestRecord[] = [];
    for (const cutoff of STALE_CUTOFFS) {
      try {
        const rows = await this.store.settleStale({
          at: now,
          createdAtOrBefore: new Date(now.getTime() - cutoff.ageMs),
          kinds: cutoff.kinds,
        });
        settled.push(...rows);
      } catch {
        // The next pass retries; a stale row stays unsendable either way.
      }
    }
    return settled;
  }

  private async failExhaustedRequests(): Promise<number> {
    try {
      const failed = await this.store.failExhausted({ at: this.now() });
      return failed.length;
    } catch {
      return 0;
    }
  }

  private async retryPendingUnspentAttempts(): Promise<void> {
    for (const [id, { input, kind }] of this.pendingUnspentAttempts) {
      try {
        const state =
          (await this.store.releaseUnspentAttempt(input)) ?? 'committed';
        this.pendingUnspentAttempts.delete(id);
        this.options.onRefundOutcome?.({ kind, state });
      } catch {
        // Keep the known non-consuming outcome ahead of the exhausted sweep.
      }
    }
  }

  private async retryPendingConflictFailures(): Promise<void> {
    for (const [id, { input, relinquishAtMs }] of this
      .pendingConflictFailures) {
      if (this.now().getTime() >= relinquishAtMs) {
        this.pendingConflictFailures.delete(id);
        continue;
      }
      try {
        await this.store.markFailed(input);
        this.pendingConflictFailures.delete(id);
      } catch {
        // A write that committed but answered with an error leaves nothing to
        // settle, and retrying it would fail for good and block every claim.
        if (await this.isSettled(id)) this.pendingConflictFailures.delete(id);
        // Otherwise kept: no claim starts while an outcome waits to be recorded.
      }
    }
  }

  /** True once the row is no longer queued (or is gone): there is nothing to write. */
  private async isSettled(id: string): Promise<boolean> {
    try {
      const state = await this.store.readDispatchState(id);
      return state === null || state.status !== 'queued';
    } catch {
      return false;
    }
  }

  private async releaseNotification(
    failure: ClaimedFailureReport,
  ): Promise<void> {
    try {
      await this.store.releaseFailureNotification({
        id: failure.id,
        claim: failure.claim,
      });
    } catch {
      // The lease still lapses on its own, so this is a delay, not a loss.
    }
  }
}

const STALE_CUTOFFS: readonly {
  readonly ageMs: number;
  readonly kinds: readonly EmailDeliveryKind[];
}[] = [
  ...new Set(
    EMAIL_DELIVERY_KINDS.map((kind) => EMAIL_KIND_POLICIES[kind].staleCutoffMs),
  ),
].map((ageMs) => ({
  ageMs,
  kinds: EMAIL_DELIVERY_KINDS.filter(
    (kind) => EMAIL_KIND_POLICIES[kind].staleCutoffMs === ageMs,
  ),
}));
