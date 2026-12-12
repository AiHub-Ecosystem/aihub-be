import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import type {
  ClaimEmailDeliveryRequestsInput,
  ClaimedFailureReport,
  EmailDeliveryCancelReason,
  EmailDeliveryDispatchState,
  EmailDeliveryErrorCode,
  EmailDeliveryRequestRecord,
  EmailRefundUnknownReason,
  ReleaseUnspentEmailAttemptInput,
  SettleStaleEmailDeliveryRequestsInput,
} from './email-delivery-request.types';

/** A kind as persisted; it may be one only a newer release knows (ADR-0128). */
export type PersistedEmailDeliveryKind = string;

/**
 * Confirmed durable protection, refusal of an Undeliverable Recipient, or a
 * hold because an active listing depends on a key version this instance lacks
 * (#2307). A held row stays queued without spending an attempt.
 */
export type EmailAttemptReservation =
  | {
      readonly leaseExpiresAt: Date;
      readonly reservationGeneration?: number;
    }
  | 'recipient_undeliverable'
  | 'held_unavailable_listing';

export interface EmailDispatchClaimPort {
  claim(
    input: ClaimEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]>;
}

export interface EmailDispatchAttemptOutcomePort {
  /**
   * Fenced, durable first confirmed handoff; true only when this call records
   * the first-handoff timestamp. A later accepted retry may still stage its
   * provider message ID while preserving that timestamp, and never replaces a
   * different staged ID (#2339).
   */
  recordFirstProviderHandoff(input: {
    readonly id: string;
    readonly owner: string;
    readonly handedOffAt: Date;
    readonly providerMessageId: string | undefined;
  }): Promise<boolean>;
  /**
   * Counts the attempt before the provider is called, durably, and refuses a row
   * that has used its three. Counting it here rather than in the transition that
   * follows the call is what makes the cap a cap: a transition that fails leaves
   * the attempt spent, so no pass can reach the provider a fourth time.
   *
   * The same statement refuses a recipient on the Undeliverable Recipient List
   * and spends nothing then. It is the point a listing and a send are ordered
   * at: a listing committed before it stops the send, one committed after
   * it leaves the call already under way to complete (#2237). The same
   * statement also holds the row, spending nothing and cancelling nothing,
   * while any active listing carries a key version absent from this
   * instance's keyring, so an unmatchable listing can never read as empty
   * (#2307). A lookup that cannot run throws, so the request is never
   * treated as sendable.
   */
  reserveAttempt(input: {
    readonly id: string;
    readonly attemptedAt: Date;
    /** Requested renewal; reservation never shortens a later existing expiry. */
    readonly leaseExpiresAt: Date;
    readonly owner: string;
    readonly recipient: string;
  }): Promise<EmailAttemptReservation>;
  /**
   * Read-only version of the held condition in `reserveAttempt`, checked
   * before any send capacity is spent. True only while an
   * active listing carries a key version absent from this instance's
   * keyring. It spends no attempt and holds no lease, so the poller can
   * defer without taking a rate slot, daily budget, or recipient allowance.
   * The reservation statement remains the ordering point for a listing
   * committed between this check and that statement.
   */
  hasUnavailableUndeliverableListing(): Promise<boolean>;
  /**
   * Every transition below carries the claimer's identity. A batch can outlive its
   * lease under a database stall or a paused process, and a claim that lapsed and
   * was taken by another instance must not be writable by the first one: it would
   * spend an attempt the new owner is spending, or clear the new owner's lease.
   * Requiring `owner` to still hold the row is what makes the lease a fence and
   * not a hint, so an update that matched nothing is a lost race rather than a
   * second writer.
   */
  /** Reverts a known non-consuming provider response and defers the row atomically. */
  releaseUnspentAttempt(
    input: ReleaseUnspentEmailAttemptInput,
  ): Promise<'committed' | 'unresolved' | 'refused' | void>;
  markProviderAccepted(input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly owner: string;
    readonly providerMessageId?: string;
  }): Promise<void>;
  markFailed(input: {
    readonly id: string;
    readonly failedAt: Date;
    readonly errorCode: EmailDeliveryErrorCode;
    readonly outcomeUnknownReason?: EmailRefundUnknownReason;
    readonly owner: string;
  }): Promise<void>;
  markCancelled(input: {
    readonly id: string;
    readonly cancelledAt: Date;
    readonly reason: EmailDeliveryCancelReason;
    readonly owner: string;
  }): Promise<void>;
  recordFailedAttempt(input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly errorCode: EmailDeliveryErrorCode;
    readonly owner: string;
  }): Promise<void>;
  /**
   * Hands a claimed request back without recording an outcome, for one this
   * instance cannot finish yet. No attempt is spent and the payload stays, so the
   * next instance to claim it starts where this one stopped rather than
   * inheriting a terminal state. It is not claimable again before `retryAt`: a
   * row released for immediate reclaim would come back every pass and, once a
   * batch's worth of them existed, keep every other request from being claimed.
   */
  releaseDeferred(input: {
    readonly id: string;
    readonly owner: string;
    readonly retryAt: Date;
  }): Promise<void>;
}

export interface EmailDispatchSweepPort {
  /**
   * Settles queued requests past their kind's cutoff once no dispatch lease is
   * live. Erases the payload without opening it and records a cancellation or
   * terminal failure according to the kind.
   */
  settleStale(
    input: SettleStaleEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]>;
  /**
   * Requests that spent their last attempt without a recorded outcome, whose
   * lease has lapsed. They are given up as `failed` rather than dispatched
   * again: the attempt cap is the cap, and a row nothing else will move must not
   * keep its payload or stay silent.
   */
  failExhausted(input: {
    readonly at: Date;
  }): Promise<readonly EmailDeliveryRequestRecord[]>;
}

export interface EmailDispatchFailureReportPort {
  /**
   * Terminal requests whose notification was never recorded, oldest first, so a
   * pass that starts after the one that failed them still emits their alert. The
   * row is no longer claimable by then, which is exactly why the durable record
   * has to be readable on its own.
   *
   * Claiming them is part of the call, and it takes a lease rather than marking
   * them reported: two instances reconciling at once produce one event between
   * them, while an instance that dies before emitting leaves the row claimable
   * again when the lease lapses. `markFailureReported` is what ends the sequence.
   *
   * Reporting is at least once, not exactly once: the signal is emitted before
   * the report is recorded, and they are not one transaction. A report whose
   * record fails is claimed and emitted again (#989).
   */
  claimUnreportedFailures(input: {
    readonly limit: number;
    readonly now: Date;
    readonly leaseMs: number;
  }): Promise<readonly ClaimedFailureReport[]>;
  /**
   * Records the report, only while `claim` is still the row's claim: a
   * reporter whose lease lapsed and was claimed again changes nothing.
   */
  markFailureReported(input: {
    readonly id: string;
    readonly claim: Date;
    readonly reportedAt: Date;
  }): Promise<void>;
  /**
   * Hands a claim back without emitting, for a callback that threw. Without it
   * the row would stay invisible until the lease lapsed. Only the current
   * claim can hand it back.
   */
  releaseFailureNotification(input: {
    readonly id: string;
    readonly claim: Date;
  }): Promise<void>;
}

export interface EmailDispatchStateReadPort {
  readDispatchState(id: string): Promise<EmailDeliveryDispatchState | null>;
}

export interface EmailDispatchWalReadPort extends EmailDispatchStateReadPort {
  /**
   * Queued candidates of the given kinds, ranked by kind priority, then
   * invitation fair share, then creation time and id.
   */
  queuedIds(input: {
    readonly kinds: readonly EmailDeliveryKind[];
    readonly excludeIds: readonly string[];
    readonly limit: number;
  }): Promise<readonly string[]>;
  /** The persisted kind of each request found; a missing id has no entry. */
  readKinds(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, PersistedEmailDeliveryKind>>;
  /** One read for a batch; a missing id has no entry. */
  readDispatchStates(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, EmailDeliveryDispatchState>>;
}

export interface EmailDispatchPollerPort
  extends EmailDispatchClaimPort,
    EmailDispatchAttemptOutcomePort,
    EmailDispatchSweepPort,
    EmailDispatchFailureReportPort,
    EmailDispatchStateReadPort {}

export interface EmailDispatchMaintenancePort
  extends EmailDispatchAttemptOutcomePort,
    EmailDispatchSweepPort,
    EmailDispatchFailureReportPort,
    EmailDispatchStateReadPort {
  recoverPendingRefunds?(): Promise<void>;
}
