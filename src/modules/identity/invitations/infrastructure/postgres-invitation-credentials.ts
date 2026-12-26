import type { FindInvitationCredential } from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import type { InvalidateAllInvitations } from '@/modules/auth/shared/application/user-account-status.port';
import type { Prisma } from '@prisma-client/client';

export const findInvitationCredential: FindInvitationCredential<
  Prisma.TransactionClient
> = async (client, tokenHash) =>
  client.organizationInvitation.findUnique({
    where: { tokenHash },
    select: {
      expiresAt: true,
      consumedAt: true,
      organization: { select: { status: true } },
    },
  });

export const invalidateAllInvitations: InvalidateAllInvitations<
  Prisma.TransactionClient
> = async (transaction, occurredAt) => {
  const { count } = await transaction.organizationInvitation.updateMany({
    where: { consumedAt: null },
    data: { consumedAt: occurredAt },
  });
  return count;
};
