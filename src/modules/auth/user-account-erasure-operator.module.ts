import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import { eraseQueuedAccountEmail } from './email-delivery/infrastructure/outbox-store/postgres/postgres-account-email-erasure';
import { createEmailPayloadCipher } from './email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { EraseUserAccount } from './shared/application/user-account-erasure';
import type {
  AccountOrganizationErasure,
  EraseAccountAvatar,
  EraseUserAccountPort,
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
