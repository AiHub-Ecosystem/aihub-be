import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import type { Prisma } from '@prisma-client/client';

export async function findInvitationCredentials(
  transaction: Prisma.TransactionClient,
  invitationIds: readonly string[],
): Promise<readonly { id: string; email: string; invitedBy: string }[]> {
  return transaction.organizationInvitation.findMany({
    where: { id: { in: [...invitationIds] } },
    select: { id: true, email: true, invitedBy: true },
  });
}

export async function lockInvitationRecipient(
  transaction: Prisma.TransactionClient,
  canonicalEmail: string,
): Promise<void> {
  await identityRows(
    transaction,
    `SELECT true AS locked
       FROM pg_advisory_xact_lock(hashtextextended('invitation-recipient:' || $1::text, 0))`,
    [canonicalEmail],
  );
}

export async function eraseAccountInvitations(
  transaction: Prisma.TransactionClient,
  emails: readonly string[],
): Promise<number> {
  const { count: invitations } =
    await transaction.organizationInvitation.deleteMany({
      where: { email: { in: [...emails] } },
    });
  return invitations;
}
