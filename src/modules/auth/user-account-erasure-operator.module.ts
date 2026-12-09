import { internalError } from '@/common/errors/app-error';
import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import { eraseQueuedAccountEmail } from './email-delivery/infrastructure/outbox-store/postgres/postgres-account-email-erasure';
import { createEmailPayloadCipher } from './email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { EraseUserAccount } from './shared/application/user-account-erasure';
import type {
  AccountOrganizationErasure,
  EraseAccountAvatar,
  EraseUserAccountPort,
  UserAccountErasureStore,
} from './shared/application/user-account-erasure.port';
import type { AuthTransactionClient } from './shared/infrastructure/persistence/auth-prisma';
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
      (transaction, subject) =>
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

/**
 * Read-only status access (#2310). The write collaborators are unreachable
 * from `readStatus`, so they throw instead of loading a keyring or storage.
 */
export function createUserAccountErasureStatusReader(
  prisma: PrismaClientHolder['prisma'],
): Pick<UserAccountErasureStore, 'readStatus' | 'close'> {
  const unavailable = async (): Promise<never> => {
    throw internalError('Account erasure status is read-only');
  };
  return new PostgresUserAccountErasureRepository(prisma, unavailable, {
    lockInvitationRecipient: unavailable,
    findInvitationCredentials: unavailable,
    redactAccountAudit: unavailable,
    eraseAccountInvitations: unavailable,
  });
}
