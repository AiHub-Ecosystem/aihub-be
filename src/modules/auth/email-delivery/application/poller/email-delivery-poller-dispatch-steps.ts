import type { ValidatedEmailDelivery } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import { readEmailPayload } from '@/modules/auth/email-delivery/application/payload/email-delivery-payload.reader';
import type { EmailCredentialActionabilityPort } from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import type { EmailDeliveryRequestRecord } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type { EmailDispatchAttemptOutcomePort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import type { EmailPayloadCipherPort } from '@/modules/auth/email-delivery/application/ports/email-payload-cipher.port';
import type { EmailProviderOutageCircuitPort } from '@/modules/auth/email-delivery/application/ports/email-provider-outage-circuit.port';
import type { EmailSendRateLimiterPort } from '@/modules/auth/email-delivery/application/ports/email-send-rate-limiter.port';
import {
  type EmailMessage,
  type EmailProviderResponse,
  type EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import {
  cancelReasonOf,
  isCredentialExpired,
} from '@/modules/auth/email-delivery/application/send-policy/email-delivery-outcome.policy';
import { EmailDeliveryPollerMaintenance } from './email-delivery-poller-maintenance';
import { deferForProviderOutageResponse } from './email-delivery-poller-provider-outage';
import type {
  EmailDeliveryPollerDispatchDependencies,
  EmailDeliveryPollerOptions,
  EmailDispatchOutcome,
  EmailProviderSendResult,
} from './email-delivery-poller.types';
import type { EmailProviderPause } from './email-provider-pause';

import {
  DEFER_RETRY_MS,
  type EmailDeliveryPollerSendContext,
  acquireEmailProviderSendPermit,
  reserveEmailSendCapacity,
  sendEmailProviderAttempt,
} from './email-delivery-poller-dispatch-send';

export { DEFER_RETRY_MS };

export class EmailDeliveryPollerDispatchSteps {
  private readonly renewalMs: number;
  private readonly store: EmailDispatchAttemptOutcomePort;
  private readonly credentials: EmailCredentialActionabilityPort;
  private readonly cipher: EmailPayloadCipherPort;
  private readonly sender: EmailSenderPort;
  private readonly sendRateLimiter: EmailSendRateLimiterPort;
  private readonly providerOutageCircuit: EmailProviderOutageCircuitPort;
  private readonly now: () => Date;
  private readonly tokens: { hash(raw: string): string };
  private readonly options: EmailDeliveryPollerOptions;
  private readonly maintenance: EmailDeliveryPollerMaintenance;
  private readonly pause: EmailProviderPause;
  private readonly sendContext: EmailDeliveryPollerSendContext;
  private providerConfigurationAlerted = false;

  /** No claim and no provider call before this instant. */
  get providerPausedUntil(): number {
    return this.pause.until;
  }

  constructor(dependencies: EmailDeliveryPollerDispatchDependencies) {
    this.renewalMs = Math.max(dependencies.leaseMs, 20_000);
    this.store = dependencies.store;
    this.credentials = dependencies.credentials;
    this.cipher = dependencies.cipher;
    this.sender = dependencies.sender;
    this.sendRateLimiter = dependencies.sendRateLimiter;
    this.providerOutageCircuit = dependencies.providerOutageCircuit;
    this.now = dependencies.now;
    this.tokens = dependencies.tokens;
    this.options = dependencies.options;
    this.maintenance = dependencies.maintenance;
    this.pause = dependencies.pause;
    this.sendContext = {
      store: this.store,
      maintenance: this.maintenance,
      pause: this.pause,
      providerOutageCircuit: this.providerOutageCircuit,
      sendRateLimiter: this.sendRateLimiter,
      sender: this.sender,
      options: this.options,
      now: this.now,
      renewalMs: this.renewalMs,
    };
  }

  async readPayload(input: {
    readonly request: EmailDeliveryRequestRecord;
    readonly now: Date;
  }): Promise<ValidatedEmailDelivery | EmailDispatchOutcome> {
    const { request, now } = input;
    let delivery:
      | ValidatedEmailDelivery
      | 'key_unavailable'
      | 'unreadable'
      | 'unrecognised'
      | undefined;
    try {
      delivery = readEmailPayload(this.cipher, request);
    } catch {
      return this.maintenance.defer(request, now, DEFER_RETRY_MS);
    }
    if (delivery === 'unrecognised') {
      // Only a newer release can open it, and one will once it runs: hand the
      // row back unchanged instead of failing a payload that is not corrupt.
      this.options.onUnrecognisedPayload?.({ kind: request.kind });
      return this.maintenance.defer(request, now, DEFER_RETRY_MS);
    }
    if (delivery === 'unreadable' || delivery === 'key_unavailable') {
      // Neither outcome improves by waiting: an unreadable payload would be
      // claimed forever, and the pass cannot restore a key the keyring lost.
      // Both are failures to report, not cancellations: after the claim, fail
      // durably so the erased payload cannot sit in the queue unnoticed, and
      // the distinct codes carry each case to an operator.
      return this.maintenance.failRequest(
        request,
        now,
        delivery === 'key_unavailable'
          ? 'key_unavailable'
          : 'payload_unreadable',
      );
    }
    if (delivery === undefined) {
      // Nothing was left to send: the payload was erased before it was claimed.
      return this.maintenance.cancel(request, 'not_actionable', now);
    }
    return delivery;
  }

  async checkCredentialActionability(input: {
    readonly request: EmailDeliveryRequestRecord;
    readonly credential: ReturnType<ValidatedEmailDelivery['credential']>;
    readonly now: Date;
  }): Promise<EmailDispatchOutcome | undefined> {
    const { request, credential, now } = input;
    if (credential === undefined) return undefined;
    if (isCredentialExpired(credential.expiresAt, now)) {
      return this.maintenance.cancel(request, 'credential_expired', now);
    }

    const state = await this.credentials.check({
      kind: request.kind,
      tokenHash: this.tokens.hash(credential.token),
      now,
    });
    if (state !== 'actionable') {
      return this.maintenance.cancel(request, cancelReasonOf(state), now);
    }
    return undefined;
  }

  async renderMessage(input: {
    readonly delivery: ValidatedEmailDelivery;
    readonly now: Date;
  }): Promise<EmailMessage | undefined> {
    return input.delivery.render({
      ...(this.options.customerWebBaseUrl === undefined
        ? {}
        : { customerWebBaseUrl: this.options.customerWebBaseUrl }),
      now: input.now,
      notices: this.options.notices ?? {},
    });
  }

  async reserveProviderSend(input: {
    readonly request: EmailDeliveryRequestRecord;
    readonly credential: ReturnType<ValidatedEmailDelivery['credential']>;
    readonly message: EmailMessage;
    readonly now: Date;
  }): Promise<EmailDispatchOutcome | EmailProviderSendResult> {
    // A held row must consume no send capacity, so this read-only check runs
    // before the outage permit, the invitation recipient allowance, the rate
    // slot and the daily budget are spent. A listing committed
    // after it appears is still caught by the reservation statement, which
    // then holds the row without spending an attempt; that one row may have
    // taken capacity the ports cannot refund, which the next pass avoids.
    if (await this.store.hasUnavailableUndeliverableListing()) {
      this.maintenance.reportUndeliverableKeyHeld();
      return this.maintenance.defer(input.request, this.now(), DEFER_RETRY_MS);
    }
    const permit = await acquireEmailProviderSendPermit(this.sendContext, {
      request: input.request,
      message: input.message,
      now: input.now,
    });
    if (typeof permit === 'string') return permit;

    const capacityOutcome = await reserveEmailSendCapacity(this.sendContext, {
      request: input.request,
      credential: input.credential,
      permit,
    });
    if (capacityOutcome !== undefined) return capacityOutcome;

    return sendEmailProviderAttempt(this.sendContext, {
      request: input.request,
      credential: input.credential,
      message: input.message,
      permit,
    });
  }

  async translateProviderOutcome(input: {
    readonly request: EmailDeliveryRequestRecord;
    readonly response: EmailProviderResponse;
    readonly responseReceivedAt: Date;
    readonly probeToken: string | undefined;
    readonly generation: number | undefined;
    readonly reservationGeneration: number;
  }): Promise<EmailDispatchOutcome> {
    const {
      request,
      response,
      responseReceivedAt,
      probeToken,
      generation,
      reservationGeneration,
    } = input;
    if (
      response.status === 429 ||
      (response.status >= 500 && response.status < 600)
    ) {
      return deferForProviderOutageResponse({
        request,
        response,
        responseReceivedAt,
        probeToken,
        reservationGeneration,
        maintenance: this.maintenance,
        pause: this.pause,
      });
    }

    await this.pause.close({
      ...(probeToken === undefined ? {} : { probeToken }),
      ...(generation === undefined ? {} : { generation }),
    });

    if (response.status === 401 || response.status === 403) {
      this.pause.until = responseReceivedAt.getTime() + DEFER_RETRY_MS;
      this.reportProviderConfigurationFailure(response.status);
      await this.maintenance.releaseUnspentAttempt(
        request,
        new Date(this.pause.until),
        reservationGeneration,
        'provider_authentication',
      );
      return 'configuration_failure';
    }

    // Every send carries the row's stable key, and the provider's documented
    // 409s are both idempotency conflicts. A 409 whose body cannot be
    // classified (truncated, unparseable, unknown name) proves neither, so it
    // takes the bounded `unclassified` path rather than burning attempts as
    // `provider_rejected` for an email that may already have been handed off
    // once (#2405).
    if (response.status === 409) {
      return this.maintenance.recordIdempotencyConflict(
        request,
        response.idempotencyConflict ?? 'unclassified',
        responseReceivedAt,
        response.retryAfter,
        reservationGeneration,
      );
    }

    if (response.status === 400 || response.status === 422) {
      return this.maintenance.failRequest(
        request,
        responseReceivedAt,
        'provider_permanent_rejection',
      );
    }

    if (response.status < 200 || response.status >= 300) {
      return this.maintenance.recordFailure(
        request,
        'provider_rejected',
        responseReceivedAt,
      );
    }

    await this.maintenance.recordProviderAccepted(
      request,
      response,
      responseReceivedAt,
    );
    return (this.providerConfigurationAlerted = false), 'provider_accepted';
  }

  private reportProviderConfigurationFailure(status: 401 | 403): void {
    if (this.providerConfigurationAlerted) return;
    try {
      this.options.onProviderConfigurationFailure?.({ status });
      if (this.options.onProviderConfigurationFailure !== undefined) {
        this.providerConfigurationAlerted = true;
      }
    } catch {
      // A failed alert callback does not turn a held request into a delivery attempt.
    }
  }
}
