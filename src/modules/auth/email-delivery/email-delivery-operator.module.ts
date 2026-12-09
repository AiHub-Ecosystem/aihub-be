import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

import { EmailOutbox } from './application/outbox/email-outbox';
import { EmailOutboxBackpressureGate } from './application/outbox/email-outbox-backpressure.gate';
import type { EmailOutboxPort } from './application/ports/email-outbox.port';
import { recordEmailOutboxBackpressureRefusal } from './infrastructure/metrics/email-delivery-metrics';
import { PostgresEmailDispatchStore } from './infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { PostgresEmailOutboxQueueAge } from './infrastructure/outbox-store/postgres/postgres-email-outbox-queue-age';
import { createEmailPayloadCipher } from './infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailDeliveryRequestRepository } from './infrastructure/postgres/postgres-email-delivery-request.repository';

/** Composes the Auth adapters used by the Operator notification command. */
export function createOperatorEmailOutbox(
  prisma: PrismaClientHolder['prisma'],
  secrets: EmailOutboxRuntimeSecrets,
): EmailOutboxPort {
  const dispatchStore = new PostgresEmailDispatchStore(prisma);
  return new EmailOutbox(
    new PostgresEmailDeliveryRequestRepository(secrets),
    createEmailPayloadCipher(secrets),
    prefixedIdGenerator('edr_'),
    new EmailOutboxBackpressureGate(
      new PostgresEmailOutboxQueueAge(dispatchStore),
      recordEmailOutboxBackpressureRefusal,
    ),
  );
}
