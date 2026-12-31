import type { FindInvitationCredential } from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import type { InvalidateAllInvitations } from '@/modules/auth/shared/application/user-account-status.port';
import type {
  PrismaClient,
  PrismaTransactionClient,
} from '@/modules/persistence/persistence.module';

export const findInvitationCredential: FindInvitationCredential<
  PrismaClient | PrismaTransactionClient
> = async (client, tokenHash) =>
  client.orm.public.OrganizationInvitation.where({ tokenHash })
    .select('expiresAt', 'consumedAt')
    .include('organization', (organization) => organization.select('status'))
    .first();

export const invalidateAllInvitations: InvalidateAllInvitations<
  PrismaTransactionClient
> = async (transaction, occurredAt) => {
  return transaction.orm.public.OrganizationInvitation.where({
    consumedAt: null,
  }).updateAndCount({ consumedAt: occurredAt });
};
