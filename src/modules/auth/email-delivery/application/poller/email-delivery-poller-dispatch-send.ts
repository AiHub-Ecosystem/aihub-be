import {
  EMAIL_KIND_POLICIES,
  type ValidatedEmailDelivery,
} from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import type { EmailDeliveryRequestRecord } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type {
  EmailAttemptReservation,
  EmailDispatchAttemptOutcomePort,
} from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import type {
  EmailProviderOutageCircuitPort,
  EmailProviderSendPermit,
} from '@/modules/auth/email-delivery/application/ports/email-provider-outage-circuit.port';
import type { EmailSendRateLimiterPort } from '@/modules/auth/email-delivery/application/ports/email-send-rate-limiter.port';
import {
  type EmailMessage,
  type EmailProviderResponse,
  EmailProviderTransportError,
  type EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import {
  errorCodeOf,
  isCredentialExpired,
} from '@/modules/auth/email-delivery/application/send-policy/email-delivery-outcome.policy';
import { emailDailySendBudgetCategory } from '@/modules/auth/email-delivery/application/send-policy/email-send-daily-budget.policy';
import type { EmailDeliveryPollerMaintenance } from './email-delivery-poller-maintenance';
import type {
  AllowedEmailProviderSendPermit,
  EmailDeliveryPollerOptions,
  EmailDispatchOutcome,
  EmailProviderSendResult,
} from './email-delivery-poller.types';
import {
  EMAIL_SEND_RATE_LIMIT_RETRY_MS,
  type EmailProviderPause,
} from './email-provider-pause';

/** How long an unopened payload waits before another instance claims it. */
export const DEFER_RETRY_MS = 5 * 60_000;

export interface EmailDeliveryPollerSendContext {
  readonly store: EmailDispatchAttemptOutcomePort;
  readonly maintenance: EmailDeliveryPollerMaintenance;
  readonly pause: EmailProviderPause;
  readonly providerOutageCircuit: EmailProviderOutageCircuitPort;
  readonly sendRateLimiter: EmailSendRateLimiterPort;
  readonly sender: EmailSenderPort;
  readonly options: EmailDeliveryPollerOptions;
  readonly now: () => Date;
  readonly renewalMs: number;
}

export async function acquireEmailProviderSendPermit(
  context: EmailDeliveryPollerSendContext,
  input: {
    readonly request: EmailDeliveryRequestRecord;
    readonly message: EmailMessage;
    readonly now: Date;
  },
): Promise<AllowedEmailProviderSendPermit | EmailDispatchOutcome> {
  if (
    await context.maintenance.deferInvitationAtRecipientLimit(
      input.request,
      input.message.recipient,
      context.now(),
      EMAIL_SEND_RATE_LIMIT_RETRY_MS,
    )
  )
    return 'deferred';

  let permit: EmailProviderSendPermit;
  try {
    permit = await context.providerOutageCircuit.acquireSendPermit();
  } catch {
    return deferEmailForProviderOutage(
      context,
      input.request,
      context.now(),
      EMAIL_SEND_RATE_LIMIT_RETRY_MS,
    );
  }
  if (!permit.allowed) {
    return deferEmailForProviderOutage(
      context,
      input.request,
      context.now(),
      permit.retryAfterMs,
    );
  }
  return permit;
}

export async function reserveEmailSendCapacity(
  context: EmailDeliveryPollerSendContext,
  input: {
    readonly request: EmailDeliveryRequestRecord;
    readonly credential: ReturnType<ValidatedEmailDelivery['credential']>;
    readonly permit: AllowedEmailProviderSendPermit;
  },
): Promise<EmailDispatchOutcome | undefined> {
  let reservation;
  try {
    reservation = await context.sendRateLimiter.reserve();
  } catch {
    await context.pause.releaseProbe(input.permit.probeToken);
    return context.maintenance.defer(
      input.request,
      context.now(),
      EMAIL_SEND_RATE_LIMIT_RETRY_MS,
    );
  }
  if (!reservation.reserved) {
    await context.pause.releaseProbe(input.permit.probeToken);
    const retryAfterMs = reservation.retryAfterMs;
    return context.maintenance.defer(
      input.request,
      context.now(),
      Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : EMAIL_SEND_RATE_LIMIT_RETRY_MS,
    );
  }

  if (context.options.dailySendBudget !== undefined) {
    let budgetReservation;
    try {
      budgetReservation = await context.options.dailySendBudget.reserve(
        emailDailySendBudgetCategory(input.request.kind),
      );
    } catch {
      await context.pause.releaseProbe(input.permit.probeToken);
      return context.maintenance.defer(
        input.request,
        context.now(),
        EMAIL_SEND_RATE_LIMIT_RETRY_MS,
      );
    }
    if (!budgetReservation.reserved) {
      await context.pause.releaseProbe(input.permit.probeToken);
      const deniedAt = context.now();
      const expiresAt = input.credential?.expiresAt;
      if (expiresAt !== undefined && isCredentialExpired(expiresAt, deniedAt)) {
        return context.maintenance.cancel(
          input.request,
          'credential_expired',
          deniedAt,
        );
      }
      return context.maintenance.defer(
        input.request,
        deniedAt,
        expiresAt === undefined
          ? budgetReservation.retryAfterMs
          : Math.min(
              budgetReservation.retryAfterMs,
              Date.parse(expiresAt) - deniedAt.getTime(),
            ),
      );
    }
  }
  return undefined;
}

export async function sendEmailProviderAttempt(
  context: EmailDeliveryPollerSendContext,
  input: {
    readonly request: EmailDeliveryRequestRecord;
    readonly credential: ReturnType<ValidatedEmailDelivery['credential']>;
    readonly message: EmailMessage;
    readonly permit: AllowedEmailProviderSendPermit;
  },
): Promise<EmailDispatchOutcome | EmailProviderSendResult> {
  const { request, credential, message, permit } = input;
  // The attempt is spent before the provider is called, not recorded after it
  // answers: a transition that fails must not hand the same request another
  // pass at the provider.
  // Every time from here on is read fresh: the preflight above takes as long
  // as its dependencies do, and a backoff measured from the start of the
  // pass would let a row become claimable early (#441).
  // The same statement refuses an Undeliverable Recipient, after every wait
  // above, so a listing committed during them still stops this send (#2237).
  let reservation: EmailAttemptReservation;
  const attemptedAt = context.now();
  try {
    reservation = await context.store.reserveAttempt({
      id: request.id,
      attemptedAt,
      leaseExpiresAt: new Date(attemptedAt.getTime() + context.renewalMs),
      owner: context.options.owner,
      recipient: message.recipient,
    });
  } catch (error) {
    await context.pause.releaseProbe(permit.probeToken);
    throw error;
  }
  if (typeof reservation === 'string') {
    await context.pause.releaseProbe(permit.probeToken);
    if (reservation === 'recipient_undeliverable') {
      return context.maintenance.cancel(
        request,
        'recipient_undeliverable',
        context.now(),
      );
    }
    context.maintenance.reportUndeliverableKeyHeld();
    return context.maintenance.defer(request, context.now(), DEFER_RETRY_MS);
  }

  // The waits above can outlast the credential; this is the last check
  // before the provider call, not a promise about a concurrent revocation.
  const handoffAt = context.now();
  const policy = EMAIL_KIND_POLICIES[request.kind];
  if (
    policy.staleOutcome.status === 'failed' &&
    handoffAt.getTime() - request.createdAt.getTime() >= policy.staleCutoffMs
  ) {
    await context.pause.releaseProbe(permit.probeToken);
    return context.maintenance.failRequest(
      request,
      handoffAt,
      policy.staleOutcome.errorCode,
    );
  }
  if (
    credential !== undefined &&
    isCredentialExpired(credential.expiresAt, handoffAt)
  ) {
    await context.pause.releaseProbe(permit.probeToken);
    return context.maintenance.cancel(request, 'credential_expired', handoffAt);
  }

  // ADR-0241: reservation latency spends the lease; reply receipt cannot restart it.
  if (reservation.leaseExpiresAt.getTime() - handoffAt.getTime() < 15_000) {
    await context.pause.releaseProbe(permit.probeToken);
    await context.maintenance.releaseUnspentAttempt(
      request,
      new Date(handoffAt.getTime() + 60_000),
      reservation.reservationGeneration ?? 0,
      'lease_protection_elapsed',
    );
    return 'deferred';
  }

  let response: EmailProviderResponse;
  try {
    response = await deliverEmailProviderMessage(
      context,
      request,
      message,
      handoffAt,
    );
  } catch (error) {
    if (error instanceof EmailProviderTransportError) {
      const failedAt = context.now();
      const retryAt = await context.pause.open(0, failedAt, permit.probeToken);
      await context.maintenance.releaseUnspentAttempt(
        request,
        retryAt,
        reservation.reservationGeneration ?? 0,
        'provider_transport',
      );
      return 'provider_outage';
    }
    await context.pause.releaseProbe(permit.probeToken);
    return context.maintenance.recordFailure(
      request,
      errorCodeOf(error),
      context.now(),
    );
  }

  return {
    response,
    responseReceivedAt: context.now(),
    probeToken: permit.probeToken,
    generation: permit.generation,
    reservationGeneration: reservation.reservationGeneration ?? 0,
  };
}

export async function deferEmailForProviderOutage(
  context: EmailDeliveryPollerSendContext,
  request: EmailDeliveryRequestRecord,
  now: Date,
  retryAfterMs: number,
): Promise<'provider_outage'> {
  const safeRetryAfterMs =
    Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
      ? retryAfterMs
      : EMAIL_SEND_RATE_LIMIT_RETRY_MS;
  context.pause.extend(now.getTime() + safeRetryAfterMs);
  await context.maintenance.defer(
    request,
    now,
    Math.max(EMAIL_SEND_RATE_LIMIT_RETRY_MS, safeRetryAfterMs),
  );
  return 'provider_outage';
}

export async function deliverEmailProviderMessage(
  context: EmailDeliveryPollerSendContext,
  request: EmailDeliveryRequestRecord,
  message: EmailMessage,
  handedOffAt: Date,
): Promise<EmailProviderResponse> {
  // The row's own id is the provider idempotency key: it is already unique,
  // already durable, and already what every attempt of this request has
  // used, so an uncertain handoff can be retried without a second email.
  const response = await context.sender.send(message, {
    idempotencyKey: request.id,
  });
  try {
    if (
      await context.store.recordFirstProviderHandoff({
        id: request.id,
        owner: context.options.owner,
        handedOffAt,
        providerMessageId: response.providerMessageId,
      })
    ) {
      context.options.onFirstProviderHandoff?.({
        kind: request.kind,
        latencyMs: handedOffAt.getTime() - request.createdAt.getTime(),
      });
    }
  } catch {
    // Telemetry must not change a confirmed provider outcome.
  }
  return response;
}
