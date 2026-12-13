import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import { eraseQueuedAccountEmail } from './email-delivery/infrastructure/outbox-store/postgres/postgres-account-email-erasure';
import { createEmailPayloadCipher } from './email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { EraseUserAccount } from './shared/application/user-account-erasure';
import type {
  AccountOrganizationErasure,
  EraseAccountAvatar,
  EraseUserAccountPort,
  UserAccountErasureStatusReader,
} from './shared/application/user-account-erasure.port';
import type { AuthTransactionClient } from './shared/infrastructure/persistence/auth-prisma';
import { readUserAccountErasureStatus } from './shared/infrastructure/persistence/postgres-user-account-erasure-status';
import { PostgresUserAccountErasureRepository } from './shared/infrastructure/persistence/postgres-user-account-erasure.repository';

export function createUserAccountErasure(
  prisma: PrismaClientHolder['prisma'],
  emailOutboxSecrets: () => EmailOutboxRuntimeSecrets,
  organizations: AccountOrganizationErasure<AuthTransactionClient>,
  eraseAvatar: EraseAccountAvatar,
): EraseUserAccountPort {
  return new EraseUserAccount(
    new PostgresUserAccountErasureRepository(
      prisma,
      async (transaction, subject) =>
        eraseQueuedAccountEmail(
          transaction,
          () => createEmailPayloadCipher(emailOutboxSecrets()),
          subject,
          organizations.findInvitationCredentials,
        ),
      organizations,
    ),
    eraseAvatar,
  );
}

/** Read-only status access (#2310): no keyring, storage, or writes. */
export function createUserAccountErasureStatusReader(
  prisma: PrismaClientHolder['prisma'] & {
    close?: () => Promise<void>;
  },
): UserAccountErasureStatusReader {
  return {
    readStatus: async (userAccountId) =>
      readUserAccountErasureStatus(prisma, userAccountId),
    close: async () => {
      await prisma.close?.();
    },
  };
}
