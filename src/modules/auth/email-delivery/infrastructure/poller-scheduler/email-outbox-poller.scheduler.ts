import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';

import { isShuttingDown } from '@/common/http/runtime/background-work-drain';
import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import { JitteredTimer, jitteredDelayMs } from '@/common/time/jittered-timer';
import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type { EmailDailySendBudgetUsage } from '@/modules/auth/email-delivery/application/ports/email-send-daily-budget.port';
import {
  type EmailDeliveryKindLabel,
  type EmailOutboxBacklogSample,
  type EmailOutboxCancellationSample,
  type EmailRefundUnresolvedAgeSample,
  recordEmailDeliveryFailed,
  recordEmailOutboxUndeliverableKeyHeld,
  recordEmailOutboxUnrecognisedPayload,
  setEmailDailySendBudgetSource,
  setEmailOutboxBacklogSource,
  setEmailOutboxCancellationSource,
  setEmailOutboxUndeliverableKeyHeldSource,
  setEmailOutboxWalHealthSource,
  setEmailProviderOutageDurationSource,
  setEmailRefundUnresolvedAgeSource,
} from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';
import { emailOutboxFailureClass } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-outbox-failure-class';
import { RetiredKeyVersionLiveError } from '@/modules/auth/shared/infrastructure/address-window-counter';

/** How often an instance reconciles stale and terminal delivery rows. */
export const EMAIL_OUTBOX_RECONCILE_INTERVAL_MS = 5_000;
export const AUTH_EMAIL_RECIPIENT_LIMIT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

export interface EmailOutboxPollerSchedulerOptions {
  readonly poller: EmailDeliveryPoller;
  readonly intervalMs?: number;
  readonly enabled?: boolean;
  readonly walDispatchEnabled?: boolean;
  readonly backlog?: () => Promise<readonly EmailOutboxBacklogSample[]>;
  readonly pruneExpiredRecipientLimits?: () => Promise<number>;
  readonly pruneResendWebhookEvents?: () => Promise<number>;
  readonly pruneUndeliverableRecipients?: () => Promise<number>;
  readonly cancellations?: () => Promise<
    readonly EmailOutboxCancellationSample[]
  >;
  readonly refundUnresolvedAge?: () => Promise<
    readonly EmailRefundUnresolvedAgeSample[]
  >;
  readonly dailyBudget?: () => Promise<EmailDailySendBudgetUsage>;
  readonly providerOutageDuration?: () => Promise<number>;
  readonly verifyRecipientKeyVersions?: () => Promise<void>;
  readonly readMissingQueuedKeyVersions?: () => Promise<readonly string[]>;
  readonly hasUnavailableUndeliverableListing?: () => Promise<boolean>;
  readonly emailOutboxKeyring?: EmailOutboxKeyringIdentity;
  readonly walSlotHealth?: () => Promise<{
    readonly active: boolean;
    readonly retainedBytes: number;
    readonly safeBytes: number | null;
    readonly status: 'reserved' | 'extended' | 'unreserved' | 'lost';
  } | null>;
}

/** The keyring identity the start log reports: the current id and every loaded id. */
export interface EmailOutboxKeyringIdentity {
  readonly currentKeyId: string;
  readonly loadedKeyIds: readonly string[];
}

/**
 * Runs the poller in this instance, against this instance's own database
 * (ADR-0074). There is no separate worker container: every process that serves
 * requests also serves the outbox, and the database lease is what keeps two of
 * them off the same row.
 *
 * Disabled under test, where a background pass would dispatch rows another
 * suite is asserting on. That is the one condition that stops it: an instance
 * that forgets to run would leave accepted mail unsent, so the default is on.
 */
@Injectable()
export class EmailOutboxPollerScheduler
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(EmailOutboxPollerScheduler.name);
  private readonly poller: EmailDeliveryPoller;
  private readonly intervalMs: number;
  private readonly enabled: boolean;
  private readonly walDispatchEnabled: boolean;
  private readonly backlog?:
    | (() => Promise<readonly EmailOutboxBacklogSample[]>)
    | undefined;
  private readonly pruneExpiredRecipientLimits?:
    | (() => Promise<number>)
    | undefined;
  private readonly pruneResendWebhookEvents?:
    | (() => Promise<number>)
    | undefined;
  private readonly pruneUndeliverableRecipients?:
    | (() => Promise<number>)
    | undefined;
  private readonly cancellations?:
    | (() => Promise<readonly EmailOutboxCancellationSample[]>)
    | undefined;
  private readonly refundUnresolvedAge?:
    | (() => Promise<readonly EmailRefundUnresolvedAgeSample[]>)
    | undefined;
  private readonly dailyBudget?:
    | EmailOutboxPollerSchedulerOptions['dailyBudget']
    | undefined;
  private readonly providerOutageDuration?: (() => Promise<number>) | undefined;
  private readonly verifyRecipientKeyVersions?:
    | (() => Promise<void>)
    | undefined;
  private readonly readMissingQueuedKeyVersions?:
    | (() => Promise<readonly string[]>)
    | undefined;
  private readonly hasUnavailableUndeliverableListing?:
    | (() => Promise<boolean>)
    | undefined;
  private readonly emailOutboxKeyring: EmailOutboxKeyringIdentity | undefined;
  private readonly walSlotHealth?: EmailOutboxPollerSchedulerOptions['walSlotHealth'];
  private readonly timer: JitteredTimer;
  private readonly cleanupTimer: JitteredTimer;
  private running = false;
  private pruning = false;
  private recipientKeyGatePassed = false;
  private recipientKeyGateReported = false;

  /**
   * `backlog` feeds the queue-age gauges. It is registered beside the timer
   * rather than read by the poller, so the gauges keep reporting from the table
   * even when passes stop running — which is the outage they exist to show.
   */
  constructor(options: EmailOutboxPollerSchedulerOptions) {
    this.poller = options.poller;
    this.intervalMs = options.intervalMs ?? EMAIL_OUTBOX_RECONCILE_INTERVAL_MS;
    this.enabled = options.enabled ?? true;
    this.walDispatchEnabled = options.walDispatchEnabled ?? true;
    this.backlog = options.backlog;
    this.pruneExpiredRecipientLimits = options.pruneExpiredRecipientLimits;
    this.pruneResendWebhookEvents = options.pruneResendWebhookEvents;
    this.pruneUndeliverableRecipients = options.pruneUndeliverableRecipients;
    this.cancellations = options.cancellations;
    this.refundUnresolvedAge = options.refundUnresolvedAge;
    this.dailyBudget = options.dailyBudget;
    this.providerOutageDuration = options.providerOutageDuration;
    this.verifyRecipientKeyVersions = options.verifyRecipientKeyVersions;
    this.readMissingQueuedKeyVersions = options.readMissingQueuedKeyVersions;
    this.hasUnavailableUndeliverableListing =
      options.hasUnavailableUndeliverableListing;
    this.emailOutboxKeyring = options.emailOutboxKeyring;
    this.walSlotHealth = options.walSlotHealth;
    // Jittered rather than a fixed grid, so replicas that boot together do not
    // poll the shared database in the same instant (#1869). A pending tick
    // never holds the process open; the lease releases a claim once it lapses.
    this.timer = new JitteredTimer(() => void this.pass(), this.intervalMs);
    this.cleanupTimer = new JitteredTimer(
      () => void this.pruneExpiredRecipientCounters(),
      AUTH_EMAIL_RECIPIENT_LIMIT_CLEANUP_INTERVAL_MS,
    );
  }

  /**
   * The keyring retention check runs before any timer starts: a keyring that
   * dropped a version with live recipient windows refuses the boot instead of
   * silently resetting every ceiling under it (#1130). Nest awaits this hook,
   * so its rejection fails startup. A counter table that cannot be read - the
   * image-boot contract boots without a database - defers the verdict instead:
   * the gate retries before every pass, and no pass runs until it resolves,
   * so the ceiling is never reset either way.
   */
  async onModuleInit(): Promise<void> {
    if (!this.enabled) return;
    // One start-up line naming the current and loaded Email Outbox key IDs,
    // so the runbook can confirm every tier before the current ID is switched
    // (#2307). It never refuses to boot and never carries key material.
    if (this.emailOutboxKeyring !== undefined) {
      this.logger.log({
        event: 'email_outbox_keyring_loaded',
        current_key_id: this.emailOutboxKeyring.currentKeyId,
        loaded_key_ids: [...this.emailOutboxKeyring.loadedKeyIds],
      });
    }
    if (this.backlog !== undefined) {
      setEmailOutboxBacklogSource(this.backlog);
    }
    if (this.cancellations !== undefined) {
      setEmailOutboxCancellationSource(this.cancellations);
    }
    setEmailRefundUnresolvedAgeSource(this.refundUnresolvedAge);
    if (this.dailyBudget !== undefined) {
      setEmailDailySendBudgetSource(this.dailyBudget);
    }
    if (this.providerOutageDuration !== undefined) {
      setEmailProviderOutageDurationSource(this.providerOutageDuration);
    }
    if (this.walSlotHealth !== undefined) {
      setEmailOutboxWalHealthSource(this.walSlotHealth);
    }
    setEmailOutboxUndeliverableKeyHeldSource(
      this.hasUnavailableUndeliverableListing,
    );
    await this.reportMissingQueuedKeyVersions();
    await this.runRecipientKeyGate(true);
    this.timer.start();
    if (
      this.pruneExpiredRecipientLimits !== undefined ||
      this.pruneResendWebhookEvents !== undefined ||
      this.pruneUndeliverableRecipients !== undefined
    ) {
      // The startup prune already ran, so the first cleanup tick waits a
      // jittered full interval rather than a stagger within one.
      void this.pruneExpiredRecipientCounters();
      this.cleanupTimer.start(
        jitteredDelayMs(AUTH_EMAIL_RECIPIENT_LIMIT_CLEANUP_INTERVAL_MS),
      );
    }
  }

  /**
   * Runs the keyring gate once it has not passed. A confirmed retired version
   * refuses the boot when `booting`; afterwards it keeps every pass held with
   * one error line, and the queue-age alert is what carries it to an operator.
   * Any other failure means the counter table could not be read, and the gate
   * simply stays unresolved until a pass tick can read it.
   */
  private async runRecipientKeyGate(booting: boolean): Promise<boolean> {
    if (
      this.verifyRecipientKeyVersions === undefined ||
      this.recipientKeyGatePassed
    ) {
      return true;
    }
    try {
      await this.verifyRecipientKeyVersions();
      this.recipientKeyGatePassed = true;
      return true;
    } catch (error) {
      if (booting && error instanceof RetiredKeyVersionLiveError) {
        throw error;
      }
      if (!this.recipientKeyGateReported) {
        this.recipientKeyGateReported = true;
        this.logger.error({
          event: 'email_outbox_keyring_gate_not_passed',
          failure_class: emailOutboxFailureClass(error),
        });
      }
      return false;
    }
  }

  private async reportMissingQueuedKeyVersions(): Promise<void> {
    if (this.readMissingQueuedKeyVersions === undefined) return;
    try {
      const versions = await this.readMissingQueuedKeyVersions();
      if (versions.length > 0) {
        this.logger.error({
          event: 'email_outbox_key_versions_unavailable',
          missing_key_version_count: versions.length,
        });
      }
    } catch (error: unknown) {
      this.logger.error({
        event: 'email_outbox_key_version_check_failed',
        failure_class: emailOutboxFailureClass(error),
      });
    }
  }

  onApplicationShutdown(): void {
    this.timer.stop();
    this.cleanupTimer.stop();
    if (this.backlog !== undefined) {
      setEmailOutboxBacklogSource(undefined);
    }
    if (this.cancellations !== undefined) {
      setEmailOutboxCancellationSource(undefined);
    }
    setEmailRefundUnresolvedAgeSource(undefined);
    if (this.dailyBudget !== undefined) {
      setEmailDailySendBudgetSource(undefined);
    }
    if (this.providerOutageDuration !== undefined) {
      setEmailProviderOutageDurationSource(undefined);
    }
    if (this.walSlotHealth !== undefined)
      setEmailOutboxWalHealthSource(undefined);
    setEmailOutboxUndeliverableKeyHeldSource(undefined);
  }

  /** Returns the ids the pass claimed; an unclaimed id stays queued. */
  async dispatchRequests(
    requestIds: readonly string[],
  ): Promise<readonly string[]> {
    if (isShuttingDown()) return [];
    // Join the shutdown drain before the first asynchronous boundary, so a
    // recipient-key gate query that is still pending cannot be closed under
    // Postgres while shutdown waits (#833).
    backgroundWorkStarted();
    try {
      if (!(await this.runRecipientKeyGate(false))) return [];
      if (isShuttingDown()) return [];
      return (await this.poller.runOnce({ requestIds })).claimedIds;
    } finally {
      backgroundWorkSettled();
    }
  }

  /**
   * One pass, skipped while an earlier one is still running. A batch can take
   * longer than the interval, and stacking passes would claim rows this instance
   * is already sending.
   *
   * A pass is background work: closing the server waits for it, within the
   * shutdown drain, before any connection it uses is closed. None starts once
   * shutdown has begun (#833). The single-flight guard and the drain
   * registration both run before the asynchronous recipient-key gate, so
   * ticks during a pending gate cannot start another gate query or pass,
   * and the drain cannot finish while the gate's Postgres work is active.
   */
  private async pass(): Promise<void> {
    if (this.running || isShuttingDown()) return;
    this.running = true;
    backgroundWorkStarted();
    try {
      if (!(await this.runRecipientKeyGate(false))) return;
      if (isShuttingDown()) return;
      const summary = this.walDispatchEnabled
        ? await this.poller.reconcile()
        : await this.poller.runOnce();
      if (summary.cancelled > 0 || summary.failed > 0) {
        this.logger.log({
          event: 'email_outbox_reconciliation_completed',
          cancelled: summary.cancelled,
          failed: summary.failed,
        });
      }
    } catch {
      this.logger.error({ event: 'email_outbox_reconciliation_failed' });
    } finally {
      this.running = false;
      backgroundWorkSettled();
    }
  }

  /**
   * The hourly cleanup of expired recipient counters, guarded like a pass:
   * none starts once shutdown has begun, and one already running joins the
   * background-work drain, so the pool is never closed under its DELETE
   * (#1134).
   */
  private async pruneExpiredRecipientCounters(): Promise<void> {
    if (this.pruning || isShuttingDown()) return;
    this.pruning = true;
    backgroundWorkStarted();
    try {
      for (const [cleanup, event] of [
        [
          this.pruneExpiredRecipientLimits,
          'authentication_email_recipient_counter_cleanup_failed',
        ],
        [this.pruneResendWebhookEvents, 'resend_webhook_event_cleanup_failed'],
        [
          this.pruneUndeliverableRecipients,
          'undeliverable_recipient_cleanup_failed',
        ],
      ] as const) {
        try {
          const deleted = await cleanup?.();
          if (event === 'undeliverable_recipient_cleanup_failed') {
            this.logger.log({
              event: 'undeliverable_recipient_cleanup_completed',
              deleted_count: deleted ?? 0,
            });
          }
        } catch (error: unknown) {
          this.logger.error({
            event,
            failure_class: emailOutboxFailureClass(error),
          });
        }
      }
    } finally {
      this.pruning = false;
      backgroundWorkSettled();
    }
  }
}

/**
 * A terminal failure is the one outbox event that pages, so it emits a metric
 * and a structured log line — and neither carries a recipient address, a token,
 * a message body, or anything the provider said in response.
 */
export function reportTerminalEmailDeliveryFailure(failure: {
  readonly id: string;
  readonly kind: EmailDeliveryKindLabel;
  readonly errorCode: string;
}): void {
  recordEmailDeliveryFailed(failure.kind);
  new Logger('EmailOutboxDispatch').error({
    event: 'email_delivery_request_terminal_failure',
    delivery_request_id: failure.id,
    kind: failure.kind,
    error_code: failure.errorCode,
  });
}

/**
 * A payload only a newer release can open is handed back, not failed. The
 * metric and the log line carry the kind alone: no id, address, or payload.
 */
export function reportUnrecognisedEmailPayload(request: {
  readonly kind: EmailDeliveryKindLabel;
}): void {
  recordEmailOutboxUnrecognisedPayload(request.kind);
  new Logger('EmailOutboxDispatch').warn({
    event: 'email_delivery_payload_unrecognised',
    kind: request.kind,
  });
}

/**
 * A dispatch held because an active listing depends on a key version this
 * instance does not hold (#2307). The metric and the log line carry neither
 * the version, an address, an HMAC, nor ciphertext — all unbounded.
 */
export function reportUndeliverableKeyHeldDispatch(): void {
  recordEmailOutboxUndeliverableKeyHeld();
  new Logger('EmailOutboxDispatch').error({
    event: 'email_dispatch_held_unavailable_undeliverable_listing',
  });
}

/** Emits one bounded signal when the provider rejects its configured credentials. */
export function reportEmailProviderConfigurationFailure(failure: {
  readonly status: 401 | 403;
}): void {
  new Logger('EmailOutboxDispatch').error({
    event: 'email_provider_credentials_rejected',
    status: failure.status,
  });
}

/** Distinguishes two instances of the same deployment in the lease column. */
export function emailOutboxLeaseOwner(): string {
  return `outbox-${randomUUID()}`;
}
