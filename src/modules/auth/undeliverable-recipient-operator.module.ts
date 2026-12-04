import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import type { UndeliverableRecipientRepository } from './email-deliverability/application/undeliverable-recipient-operations.port';
import { PostgresUndeliverableRecipientRepository } from './email-deliverability/infrastructure/postgres-undeliverable-recipient-operations';

export function createOperatorUndeliverableRecipientRepository(
  client: PrismaClientHolder['prisma'] & {
    readonly close?: () => Promise<void>;
  },
  secrets: EmailOutboxRuntimeSecrets,
): UndeliverableRecipientRepository {
  return new PostgresUndeliverableRecipientRepository(client, secrets);
}
