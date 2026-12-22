import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import type { AuthSqlClient } from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

import { EmailOutbox } from './application/outbox/email-outbox';
import { EmailOutboxBackpressureGate } from './application/outbox/email-outbox-backpressure.gate';
import type { EmailDeliveryTransaction } from './application/ports/email-delivery-request.port';
import type { EmailOutboxPort } from './application/ports/email-outbox.port';
import type { EmailRestoreRecoveryStore } from './application/ports/email-restore-recovery.port';
import { recordEmailOutboxBackpressureRefusal } from './infrastructure/metrics/email-delivery-metrics';
import { PostgresEmailDispatchStore } from './infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { PostgresEmailOutboxQueueAge } from './infrastructure/outbox-store/postgres/postgres-email-outbox-queue-age';
import { PostgresEmailRestoreRecoveryStore } from './infrastructure/outbox-store/postgres/postgres-email-restore-recovery';
import { createEmailPayloadCipher } from './infrastructure/payload-cipher/email-payload-cipher';
import { createEmailDeliveryTransaction as createTransactionHandle } from './infrastructure/postgres/email-delivery-transaction';
import { PostgresEmailDeliveryRequestRepository } from './infrastructure/postgres/postgres-email-delivery-request.repository';

export function createEmailDeliveryTransaction(
  client: AuthSqlClient,
): EmailDeliveryTransaction {
  return createTransactionHandle(client);
}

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

/** Composes the restored-outbox recovery the Operator CLI runs under the fence. */
export function createOperatorEmailRestoreRecovery(
  client: PrismaClientHolder['prisma'] & {
    readonly close?: () => Promise<void>;
  },
): EmailRestoreRecoveryStore {
  return new PostgresEmailRestoreRecoveryStore(client);
}
