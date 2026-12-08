import type { EmailCredentialActionabilityPort } from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import type { EmailNoticeResolvers } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { EmailDeliveryRequestRecord } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import type { EmailDispatchAttemptOutcomePort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import type { EmailPayloadCipherPort } from '@/modules/auth/email-delivery/application/ports/email-payload-cipher.port';
import type {
  EmailProviderOutageCircuitPort,
  EmailProviderSendPermit,
} from '@/modules/auth/email-delivery/application/ports/email-provider-outage-circuit.port';
import type { EmailDailySendBudgetPort } from '@/modules/auth/email-delivery/application/ports/email-send-daily-budget.port';
import type { EmailSendRateLimiterPort } from '@/modules/auth/email-delivery/application/ports/email-send-rate-limiter.port';
import type {
  EmailProviderResponse,
  EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import type {
  EmailDeliveryPollerMaintenance,
  EmailDeliveryPollerMaintenanceOptions,
} from './email-delivery-poller-maintenance';
import type { EmailProviderPause } from './email-provider-pause';

export interface EmailDeliveryPollerOptions
  extends EmailDeliveryPollerMaintenanceOptions {
  /** Validated by the Auth composition root; unset deployments use token-only copy. */
  readonly customerWebBaseUrl?: string;
  /** Filled by the modules that own a notice's facts; see the port. */
  readonly notices?: EmailNoticeResolvers;
  readonly batchSize?: number;
  readonly leaseMs?: number;
  /** True once shutdown has begun: no claim, and no provider call, after it. */
  readonly shouldStop?: () => boolean;
  /** One safe signal per credential outage, reset by the next accepted send. */
  readonly onProviderConfigurationFailure?: (failure: {
    readonly status: 401 | 403;
  }) => void;
  /** Runtime dispatch supplies the shared durable account budget. */
  readonly dailySendBudget?: Pick<EmailDailySendBudgetPort, 'reserve'>;
  /** One bounded signal per pass for a request only a newer release can open. */
  readonly onUnrecognisedPayload?: (request: {
    readonly kind: EmailDeliveryRequestRecord['kind'];
  }) => void;
  /** Once per request, after a provider response confirms its first handoff. */
  readonly onFirstProviderHandoff?: (handoff: {
    readonly kind: EmailDeliveryRequestRecord['kind'];
    readonly latencyMs: number;
  }) => void;
}

export type EmailDeliveryPollerDispatchDependencies = {
  readonly leaseMs: number;
  readonly store: EmailDispatchAttemptOutcomePort;
  readonly credentials: EmailCredentialActionabilityPort;
  readonly cipher: EmailPayloadCipherPort;
  readonly sender: EmailSenderPort;
  readonly sendRateLimiter: EmailSendRateLimiterPort;
  readonly providerOutageCircuit: EmailProviderOutageCircuitPort;
  readonly now: () => Date;
  readonly tokens: { hash(raw: string): string };
  readonly options: EmailDeliveryPollerOptions;
  readonly maintenance: EmailDeliveryPollerMaintenance;
  readonly pause: EmailProviderPause;
};

export type EmailProviderSendResult = {
  readonly response: EmailProviderResponse;
  readonly responseReceivedAt: Date;
  readonly probeToken: string | undefined;
  readonly generation: number | undefined;
  readonly reservationGeneration: number;
};

export type AllowedEmailProviderSendPermit = Extract<
  EmailProviderSendPermit,
  { readonly allowed: true }
>;

export type EmailDispatchOutcome =
  | 'provider_accepted'
  | 'cancelled'
  | 'failed'
  | 'retried'
  | 'deferred'
  | 'provider_outage'
  | 'configuration_failure';
