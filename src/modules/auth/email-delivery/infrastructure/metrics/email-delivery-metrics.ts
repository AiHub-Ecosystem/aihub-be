import type { EmailRefundOutcomeState } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import { Counter, Histogram } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import { registerEmailDailySendBudgetMetric } from './email-daily-send-budget-metric';
import {
  type EmailOutboxBacklogSample,
  registerEmailOutboxBacklogMetric,
} from './email-outbox-backlog-metric';
import { registerEmailOutboxBackpressureMetric } from './email-outbox-backpressure-metric';
import {
  type EmailDeliveryKindLabel,
  registerEmailOutboxCancellationMetric,
} from './email-outbox-cancellation-metric';
import { registerEmailOutboxUndeliverableKeyHeldMetric } from './email-outbox-undeliverable-key-held-metric';
import {
  type EmailOutboxWalConsumerState,
  type EmailOutboxWalSlotHealthSample,
  registerEmailOutboxWalMetric,
} from './email-outbox-wal-metric';
import { registerEmailProviderOutageMetric } from './email-provider-outage-metric';
import {
  type EmailRefundUnresolvedAgeSample,
  registerEmailRefundOutcomeMetrics,
} from './email-refund-outcomes-metric';

export type {
  EmailOutboxWalConsumerState,
  EmailOutboxWalSlotHealthSample,
} from './email-outbox-wal-metric';
export type { EmailRefundUnresolvedAgeSample } from './email-refund-outcomes-metric';
export type { EmailOutboxBacklogSample } from './email-outbox-backlog-metric';
export type {
  EmailDeliveryKindLabel,
  EmailOutboxCancellationSample,
} from './email-outbox-cancellation-metric';

const emailOutboxWalMetric = registerEmailOutboxWalMetric(registry);
const emailOutboxBacklogMetric = registerEmailOutboxBacklogMetric(registry);
const emailOutboxUndeliverableKeyHeldMetric =
  registerEmailOutboxUndeliverableKeyHeldMetric(registry);
const emailRefundOutcomeMetric = registerEmailRefundOutcomeMetrics(registry);

/**
 * The bounded email kinds are the whole label domain, so this counter cannot grow
 * a series per recipient. Cancellation has a separate durable timestamp gauge;
 * only `credential_expired` pages, while routine lifecycle reasons stay quiet.
 */
const emailDeliveryFailedTotal = new Counter({
  name: 'aihub_email_delivery_failed_total',
  help: 'Email Delivery Requests that used all their attempts without provider acceptance.',
  labelNames: ['kind'],
  registers: [registry],
});

/**
 * Counts passes that handed back a request whose payload only a newer release
 * can open (#484). Labelled by the bounded email kind, never by payload.
 */
const emailOutboxUnrecognisedPayloadTotal = new Counter({
  name: 'aihub_email_outbox_unrecognised_payload_total',
  help: 'Email Delivery Requests handed back because their payload holds a value this release does not know.',
  labelNames: ['kind'],
  registers: [registry],
});

const emailProviderMessageIdParseErrorTotal = new Counter({
  name: 'aihub_email_provider_message_id_parse_error_total',
  help: 'Accepted email responses whose provider message ID was missing or malformed.',
  labelNames: ['kind', 'reason'],
  registers: [registry],
});

const emailProviderAcceptedTotal = new Counter({
  name: 'aihub_email_outbox_provider_accepted_total',
  help: 'Email Delivery Requests accepted by the provider on their first handoff, by kind.',
  labelNames: ['kind'],
  registers: [registry],
});

/**
 * Counts WAL messages for a kind only a newer release knows (#2005). No label:
 * the kind is outside this release's bounded label domain.
 */
const emailOutboxUnsupportedKindTotal = new Counter({
  name: 'aihub_email_outbox_unsupported_kind_total',
  help: 'Email Delivery WAL messages skipped because their kind is unknown to this release.',
  registers: [registry],
});

export function recordEmailOutboxUnsupportedKind(): void {
  emailOutboxUnsupportedKindTotal.inc();
}

/**
 * Counts dispatches held because an active Undeliverable Recipient listing
 * depends on a key version this instance does not hold (#2307). An
 * unlabelled counter is exposed at 0 from registration. No label: the key
 * version, the address and the listing are all unbounded.
 */
const emailOutboxUndeliverableKeyHeldTotal = new Counter({
  name: 'aihub_email_outbox_undeliverable_key_held_total',
  help: 'Email dispatches held because an active Undeliverable Recipient listing depends on a key version this instance does not hold.',
  registers: [registry],
});

export function recordEmailOutboxUndeliverableKeyHeld(): void {
  emailOutboxUndeliverableKeyHeldTotal.inc();
}

export function setEmailOutboxUndeliverableKeyHeldSource(
  source: (() => Promise<boolean>) | undefined,
): void {
  emailOutboxUndeliverableKeyHeldMetric.setSource(source);
}

/**
 * Queue-to-first-handoff latency (#2005): one sample per request, once a provider
 * response confirms its first handoff, measured from durable creation. The 12-second bucket is the
 * password-reset alert bound.
 */
const emailOutboxFirstHandoffSeconds = new Histogram({
  name: 'aihub_email_outbox_first_handoff_seconds',
  help: 'Seconds from durable Email Delivery Request creation to its first provider handoff, by kind.',
  labelNames: ['kind'],
  buckets: [0.25, 0.5, 1, 2, 5, 12, 30, 60, 300, 900],
  registers: [registry],
});

export function recordEmailOutboxFirstHandoff(handoff: {
  readonly kind: EmailDeliveryKindLabel;
  readonly latencyMs: number;
}): void {
  emailProviderAcceptedTotal.inc({ kind: handoff.kind });
  emailOutboxFirstHandoffSeconds.observe(
    { kind: handoff.kind },
    Math.max(0, handoff.latencyMs) / 1_000,
  );
}

export function recordEmailDeliveryFailed(kind: EmailDeliveryKindLabel): void {
  emailDeliveryFailedTotal.inc({ kind });
}

export function recordEmailOutboxUnrecognisedPayload(
  kind: EmailDeliveryKindLabel,
): void {
  emailOutboxUnrecognisedPayloadTotal.inc({ kind });
}

export function recordEmailProviderMessageIdParseError(
  kind: EmailDeliveryKindLabel,
  reason: 'missing' | 'malformed',
): void {
  emailProviderMessageIdParseErrorTotal.inc({ kind, reason });
}

export function setEmailOutboxWalHealthSource(
  source: (() => Promise<EmailOutboxWalSlotHealthSample | null>) | undefined,
): void {
  emailOutboxWalMetric.setSource(source);
}

export function setEmailOutboxWalConsumerState(
  state: EmailOutboxWalConsumerState,
): void {
  emailOutboxWalMetric.setConsumerState(state);
}

/**
 * Registers where the backlog gauges read from. Only the process that owns an
 * outbox registers one; until then the gauges expose no series.
 */
export function setEmailOutboxBacklogSource(
  source: (() => Promise<readonly EmailOutboxBacklogSample[]>) | undefined,
): void {
  emailOutboxBacklogMetric.setSource(source);
}

export const setEmailOutboxCancellationSource =
  registerEmailOutboxCancellationMetric(registry);
const emailOutboxBackpressureMetric =
  registerEmailOutboxBackpressureMetric(registry);
export const recordEmailOutboxBackpressureRefusal = (kind: string): void =>
  emailOutboxBackpressureMetric.record(kind);
export const setEmailDailySendBudgetSource =
  registerEmailDailySendBudgetMetric(registry);
export const setEmailProviderOutageDurationSource =
  registerEmailProviderOutageMetric(registry);

export function setEmailRefundUnresolvedAgeSource(
  source:
    | (() => Promise<readonly EmailRefundUnresolvedAgeSample[]>)
    | undefined,
): void {
  emailRefundOutcomeMetric.setSource(source);
}

export function recordEmailRefundOutcome(
  kind: EmailDeliveryKindLabel,
  state: EmailRefundOutcomeState,
): void {
  emailRefundOutcomeMetric.record(kind, state);
}

/** Registers the bounded labels supplied by the owning Auth module. */
export function registerEmailDeliveryMetrics(
  kinds: readonly EmailDeliveryKindLabel[],
  backpressureKinds: readonly EmailDeliveryKindLabel[],
): void {
  emailOutboxBacklogMetric.setLabels(kinds);
  emailRefundOutcomeMetric.setKinds(kinds);
  for (const kind of kinds) {
    emailProviderAcceptedTotal.inc({ kind }, 0);
    emailDeliveryFailedTotal.inc({ kind }, 0);
    emailOutboxUnrecognisedPayloadTotal.inc({ kind }, 0);
    emailProviderMessageIdParseErrorTotal.inc({ kind, reason: 'missing' }, 0);
    emailProviderMessageIdParseErrorTotal.inc({ kind, reason: 'malformed' }, 0);
  }
  emailOutboxBackpressureMetric.registerKinds(backpressureKinds);
}
