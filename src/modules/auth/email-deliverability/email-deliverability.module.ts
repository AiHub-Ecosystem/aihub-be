import { Module } from '@nestjs/common';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import {
  RUNTIME_SECRET_PROVIDER,
  type RuntimeSecretProvider,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import {
  RESEND_WEBHOOK_EVENT_PURGER,
  RESEND_WEBHOOK_RECEIVER,
  type ResendWebhookEventPurger,
  type ResendWebhookReceiverPort,
} from './application/resend-webhook-receiver.port';
import {
  PostgresResendWebhookEventPurger,
  PostgresResendWebhookReceiver,
} from './infrastructure/postgres-resend-webhook-receiver';
import { ResendWebhookController } from './presentation/resend-webhook.controller';

@Module({
  imports: [PersistenceModule, SecretsModule],
  controllers: [ResendWebhookController],
  providers: [
    {
      provide: RESEND_WEBHOOK_RECEIVER,
      inject: [RUNTIME_PRISMA_CLIENT, RUNTIME_SECRET_PROVIDER],
      useFactory: (
        runtime: PrismaClientHolder,
        secrets: RuntimeSecretProvider,
      ): ResendWebhookReceiverPort =>
        new PostgresResendWebhookReceiver(
          runtime.prisma,
          secrets.getSnapshot().emailOutbox,
          prefixedIdGenerator('urc_'),
        ),
    },
    {
      provide: RESEND_WEBHOOK_EVENT_PURGER,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (runtime: PrismaClientHolder): ResendWebhookEventPurger =>
        new PostgresResendWebhookEventPurger(runtime.prisma),
    },
  ],
  exports: [RESEND_WEBHOOK_EVENT_PURGER],
})
export class EmailDeliverabilityModule {}
