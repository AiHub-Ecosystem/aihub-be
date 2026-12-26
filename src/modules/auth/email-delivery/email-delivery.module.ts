import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { isShuttingDown } from '@/common/http/runtime/background-work-drain';
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { hashOpaqueToken } from '@/common/security/opaque-token-issuer';
import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import {
  EmailDeliverabilityModule,
  RESEND_WEBHOOK_EVENT_PURGER,
  type ResendWebhookEventPurger,
} from '@/modules/auth/email-deliverability/public';
import {
  FIND_INVITATION_CREDENTIAL,
  type FindInvitationCredential,
} from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import { PostgresEmailCredentialRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-credential.repository';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { AuthRateLimitModule } from '@/modules/auth/rate-limit/public/auth-rate-limit.module';
import {
  assertRetainedKeyVersionsCoverLiveWindows,
  pruneExpiredAddressCounterWindows,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import type { AuthSqlClient } from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import {
  EMAIL_DAILY_BUDGET_PRISMA_CLIENT,
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';
import {
  RUNTIME_SECRET_PROVIDER,
  type RuntimeSecretProvider,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import {
  EMAIL_BACKPRESSURE_KINDS,
  EMAIL_DELIVERY_KINDS,
} from './application/email-kind-handler.registry';
import { normalizeCustomerWebBaseUrl } from './application/email-message.composer';
import { EmailOutbox } from './application/outbox/email-outbox';
import { EmailOutboxBackpressureGate } from './application/outbox/email-outbox-backpressure.gate';
import { EmailDeliveryPoller } from './application/poller/email-delivery-poller';
import {
  EMAIL_DELIVERY_ID,
  EMAIL_DELIVERY_REQUEST_WRITER,
  EMAIL_NOTICE_RESOLVERS,
  EMAIL_PAYLOAD_CIPHER,
  type EmailDeliveryRequestWriterPort,
  type EmailNoticeResolvers,
} from './application/ports/email-delivery-request.port';
import { ADMIT_EMAIL_REQUEST } from './application/ports/email-outbox-backpressure.port';
import {
  EMAIL_OUTBOX,
  type EmailOutboxPort,
} from './application/ports/email-outbox.port';
import type { EmailPayloadCipherPort } from './application/ports/email-payload-cipher.port';
import {
  EMAIL_PROVIDER_OUTAGE_CIRCUIT,
  type EmailProviderOutageCircuitPort,
} from './application/ports/email-provider-outage-circuit.port';
import {
  EMAIL_DAILY_SEND_BUDGET,
  type EmailDailySendBudgetPort,
} from './application/ports/email-send-daily-budget.port';
import {
  EMAIL_SEND_RATE_LIMITER,
  type EmailSendRateLimiterPort,
} from './application/ports/email-send-rate-limiter.port';
import {
  EMAIL_SENDER,
  type EmailSenderPort,
} from './application/ports/email-sender.port';
import { emailDailySendBudgetLimits } from './application/send-policy/email-send-daily-budget.policy';
import {
  recordEmailOutboxBackpressureRefusal,
  recordEmailOutboxFirstHandoff,
  recordEmailProviderMessageIdParseError,
  recordEmailRefundOutcome,
  registerEmailDeliveryMetrics,
} from './infrastructure/metrics/email-delivery-metrics';
import { emailDeliveryWalSlot } from './infrastructure/outbox-store/email-delivery-wal.constants';
import { missingQueuedEmailPayloadKeyVersions } from './infrastructure/outbox-store/email-outbox-key-retention';
import { PostgresEmailDispatchStore } from './infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { PostgresEmailOutboxQueueAge } from './infrastructure/outbox-store/postgres/postgres-email-outbox-queue-age';
import { EmailOutboxWalConsumer } from './infrastructure/outbox-store/wal/email-outbox-wal.consumer';
import { createEmailPayloadCipher } from './infrastructure/payload-cipher/email-payload-cipher';
import {
  EMAIL_OUTBOX_RECONCILE_INTERVAL_MS,
  EmailOutboxPollerScheduler,
  emailOutboxLeaseOwner,
  reportEmailProviderConfigurationFailure,
  reportTerminalEmailDeliveryFailure,
  reportUndeliverableKeyHeldDispatch,
  reportUnrecognisedEmailPayload,
} from './infrastructure/poller-scheduler/email-outbox-poller.scheduler';
import { PostgresEmailDailySendBudget } from './infrastructure/postgres/postgres-email-daily-send-budget';
import { PostgresEmailDeliveryRequestRepository } from './infrastructure/postgres/postgres-email-delivery-request.repository';
import { RedisEmailSendRateLimiter } from './infrastructure/redis-rate-limiter/redis-email-send-rate-limiter';
import { ResendEmailSender } from './infrastructure/resend/resend-email.sender';

registerEmailDeliveryMetrics(EMAIL_DELIVERY_KINDS, EMAIL_BACKPRESSURE_KINDS);

@Module({
  imports: [
    RuntimeConfigurationModule,
    PersistenceModule,
    SecretsModule,
    AuthRateLimitModule,
    EmailDeliverabilityModule,
  ],
  providers: [
    {
      provide: EMAIL_DELIVERY_ID,
      useFactory: () => prefixedIdGenerator('edr_'),
    },
    {
      provide: ADMIT_EMAIL_REQUEST,
      useFactory: (runtime: PrismaClientHolder): EmailOutboxBackpressureGate =>
        new EmailOutboxBackpressureGate(
          new PostgresEmailOutboxQueueAge(
            new PostgresEmailDispatchStore(runtime.prisma),
          ),
          recordEmailOutboxBackpressureRefusal,
        ),
      inject: [RUNTIME_PRISMA_CLIENT],
    },
    {
      provide: EMAIL_SENDER,
      useFactory: (
        provider: RuntimeSecretProvider,
        configuration: ConfigType<typeof appConfig>,
      ): EmailSenderPort =>
        new ResendEmailSender(
          provider.getSnapshot().resend,
          configuration.RESEND_FROM ?? '',
          fetch,
        ),
      inject: [RUNTIME_SECRET_PROVIDER, appConfig.KEY],
    },
    // Cross-aggregate mutations enqueue through this port in their own transaction.
    {
      provide: EMAIL_DELIVERY_REQUEST_WRITER,
      inject: [RUNTIME_SECRET_PROVIDER],
      useFactory: (
        provider: RuntimeSecretProvider,
      ): EmailDeliveryRequestWriterPort =>
        new PostgresEmailDeliveryRequestRepository(
          provider.getSnapshot().emailOutbox,
        ),
    },
    {
      provide: EMAIL_PAYLOAD_CIPHER,
      useFactory: (provider: RuntimeSecretProvider): EmailPayloadCipherPort =>
        createEmailPayloadCipher(provider.getSnapshot().emailOutbox),
      inject: [RUNTIME_SECRET_PROVIDER],
    },
    {
      provide: EMAIL_OUTBOX,
      inject: [
        EMAIL_DELIVERY_REQUEST_WRITER,
        EMAIL_PAYLOAD_CIPHER,
        EMAIL_DELIVERY_ID,
        ADMIT_EMAIL_REQUEST,
      ],
      useFactory: (
        requests: EmailDeliveryRequestWriterPort,
        cipher: EmailPayloadCipherPort,
        newId: ReturnType<typeof prefixedIdGenerator>,
        backpressure: EmailOutboxBackpressureGate,
      ): EmailOutboxPort =>
        new EmailOutbox(requests, cipher, newId, backpressure),
    },
    // Empty here; the module owning a notice's facts fills its slot (ADR-0120).
    {
      provide: EMAIL_NOTICE_RESOLVERS,
      useFactory: (): EmailNoticeResolvers => ({}),
    },
    {
      provide: EMAIL_SEND_RATE_LIMITER,
      inject: [RUNTIME_CONNECTION_CONFIGURATION, appConfig.KEY],
      useFactory: (
        connections: RuntimeConnectionConfigurationPort,
        configuration: ConfigType<typeof appConfig>,
      ): EmailSendRateLimiterPort =>
        new RedisEmailSendRateLimiter(
          connections.emailSendRateRedisUrl ?? '',
          configuration.AIHUB_EMAIL_SEND_RATE_LIMIT,
          configuration.AIHUB_EMAIL_SEND_RATE_DURATION_MS,
        ),
    },
    {
      provide: EMAIL_PROVIDER_OUTAGE_CIRCUIT,
      useExisting: EMAIL_SEND_RATE_LIMITER,
    },
    {
      provide: EMAIL_DAILY_SEND_BUDGET,
      inject: [EMAIL_DAILY_BUDGET_PRISMA_CLIENT, appConfig.KEY],
      useFactory: (
        database: PrismaClientHolder,
        configuration: ConfigType<typeof appConfig>,
      ): EmailDailySendBudgetPort =>
        new PostgresEmailDailySendBudget(
          () => database.pool,
          emailDailySendBudgetLimits(
            configuration.AIHUB_EMAIL_DAILY_SEND_BUDGET ?? 0,
          ),
        ),
    },
    {
      provide: EmailDeliveryPoller,
      useFactory: (
        runtime: PrismaClientHolder,
        cipher: EmailPayloadCipherPort,
        sender: EmailSenderPort,
        sendRateLimiter: EmailSendRateLimiterPort,
        providerOutageCircuit: EmailProviderOutageCircuitPort,
        dailySendBudget: EmailDailySendBudgetPort,
        invitationEmailRateLimiter: AuthRateLimiterPort,
        configuration: ConfigType<typeof appConfig>,
        notices: EmailNoticeResolvers,
        secrets: RuntimeSecretProvider,
        findInvitation: FindInvitationCredential<AuthSqlClient>,
      ): EmailDeliveryPoller => {
        const isProduction =
          configuration.NODE_ENV === 'production' ||
          configuration.NODE_ENV === 'staging';
        const customerWebBaseUrl = normalizeCustomerWebBaseUrl(
          configuration.CUSTOMER_WEB_BASE_URL,
          isProduction,
          isProduction &&
            configuration.AIHUB_RUNTIME_DATABASE_SCOPE !== 'sandbox',
        );
        return new EmailDeliveryPoller(
          new PostgresEmailDispatchStore(
            runtime.prisma,
            new PostgresEmailDeliveryRequestRepository(
              secrets.getSnapshot().emailOutbox,
            ),
          ),
          new PostgresEmailCredentialRepository(runtime.prisma, findInvitation),
          cipher,
          sender,
          sendRateLimiter,
          providerOutageCircuit,
          (): Date => new Date(),
          { hash: hashOpaqueToken },
          {
            owner: emailOutboxLeaseOwner(),
            ...(customerWebBaseUrl === undefined ? {} : { customerWebBaseUrl }),
            shouldStop: isShuttingDown,
            onTerminalFailure: reportTerminalEmailDeliveryFailure,
            onUnrecognisedPayload: reportUnrecognisedEmailPayload,
            onUndeliverableKeyHeld: reportUndeliverableKeyHeldDispatch,
            onFirstProviderHandoff: recordEmailOutboxFirstHandoff,
            onProviderMessageIdParseError:
              recordEmailProviderMessageIdParseError,
            onProviderConfigurationFailure:
              reportEmailProviderConfigurationFailure,
            onRefundOutcome: ({ kind, state }) =>
              recordEmailRefundOutcome(kind, state),
            dailySendBudget,
            invitationEmailRateLimiter,
            notices,
          },
        );
      },
      inject: [
        RUNTIME_PRISMA_CLIENT,
        EMAIL_PAYLOAD_CIPHER,
        EMAIL_SENDER,
        EMAIL_SEND_RATE_LIMITER,
        EMAIL_PROVIDER_OUTAGE_CIRCUIT,
        EMAIL_DAILY_SEND_BUDGET,
        AUTH_RATE_LIMITER,
        appConfig.KEY,
        EMAIL_NOTICE_RESOLVERS,
        RUNTIME_SECRET_PROVIDER,
        FIND_INVITATION_CREDENTIAL,
      ],
    },
    {
      provide: EmailOutboxPollerScheduler,
      useFactory: (
        poller: EmailDeliveryPoller,
        runtime: PrismaClientHolder,
        configuration: ConfigType<typeof appConfig>,
        dailyBudget: EmailDailySendBudgetPort,
        providerOutageCircuit: EmailProviderOutageCircuitPort,
        secrets: RuntimeSecretProvider,
        connections: RuntimeConnectionConfigurationPort,
        resendWebhookEvents: ResendWebhookEventPurger,
      ): EmailOutboxPollerScheduler => {
        const walSlotName = emailDeliveryWalSlot(
          configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
        );
        const outboxSecrets = secrets.getSnapshot().emailOutbox;
        const store = PostgresEmailDispatchStore.withKeyring(
          runtime.prisma,
          outboxSecrets,
          walSlotName,
        );
        return new EmailOutboxPollerScheduler({
          poller,
          intervalMs: EMAIL_OUTBOX_RECONCILE_INTERVAL_MS,
          backlog: async () => store.backlog({ now: new Date() }),
          enabled: configuration.NODE_ENV !== 'test',
          walDispatchEnabled: connections.emailWalDatabaseUrl !== undefined,
          pruneExpiredRecipientLimits: async () =>
            pruneExpiredAddressCounterWindows(runtime.prisma, new Date()),
          pruneResendWebhookEvents: async () =>
            resendWebhookEvents.prune(new Date()),
          pruneUndeliverableRecipients: async () =>
            resendWebhookEvents.pruneClosedRecipients(new Date()),
          cancellations: async () => store.cancellationTimestamps(),
          refundUnresolvedAge: async () =>
            store.refundUnresolvedAge({ now: new Date() }),
          dailyBudget: async () => dailyBudget.usage(),
          walSlotHealth: async () => store.readWalSlotHealth(),
          providerOutageDuration: async () =>
            providerOutageCircuit.readOutageDurationMs(),
          verifyRecipientKeyVersions: async () =>
            assertRetainedKeyVersionsCoverLiveWindows(
              runtime.prisma,
              outboxSecrets,
              new Date(),
            ),
          readMissingQueuedKeyVersions: async () =>
            missingQueuedEmailPayloadKeyVersions(runtime.prisma, outboxSecrets),
          hasUnavailableUndeliverableListing: async () =>
            store.hasUnavailableUndeliverableListing(),
          emailOutboxKeyring: {
            currentKeyId: outboxSecrets.currentKeyId,
            loadedKeyIds: Object.keys(outboxSecrets.keys),
          },
        });
      },
      inject: [
        EmailDeliveryPoller,
        RUNTIME_PRISMA_CLIENT,
        appConfig.KEY,
        EMAIL_DAILY_SEND_BUDGET,
        EMAIL_PROVIDER_OUTAGE_CIRCUIT,
        RUNTIME_SECRET_PROVIDER,
        RUNTIME_CONNECTION_CONFIGURATION,
        RESEND_WEBHOOK_EVENT_PURGER,
      ],
    },
    {
      provide: EmailOutboxWalConsumer,
      inject: [
        RUNTIME_PRISMA_CLIENT,
        EmailOutboxPollerScheduler,
        RUNTIME_CONNECTION_CONFIGURATION,
        appConfig.KEY,
      ],
      useFactory: (
        runtime: PrismaClientHolder,
        scheduler: EmailOutboxPollerScheduler,
        connections: RuntimeConnectionConfigurationPort,
        configuration: ConfigType<typeof appConfig>,
      ): EmailOutboxWalConsumer => {
        const walSlotName = emailDeliveryWalSlot(
          configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
        );
        const store = new PostgresEmailDispatchStore(
          runtime.prisma,
          undefined,
          walSlotName,
        );
        const replicationUrl = connections.emailWalDatabaseUrl ?? '';
        return new EmailOutboxWalConsumer({
          enabled: connections.emailWalDatabaseUrl !== undefined,
          applicationScope: connections.databaseScope,
          replicationUrl,
          store,
          scheduler,
          slotName: walSlotName,
          readConfirmedLsn: async () => store.readWalConfirmedLsn(),
        });
      },
    },
  ],
  exports: [EMAIL_OUTBOX, EMAIL_NOTICE_RESOLVERS, EMAIL_SENDER],
})
export class EmailDeliveryModule {}
