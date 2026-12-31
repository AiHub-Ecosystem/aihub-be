import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import type { PrismaTransactionClient } from '@/modules/persistence/persistence.module';

export async function findInvitationCredentials(
  transaction: PrismaTransactionClient,
  invitationIds: readonly string[],
): Promise<readonly { id: string; email: string; invitedBy: string }[]> {
  return transaction.orm.public.OrganizationInvitation.where((f) =>
    f.id.in([...invitationIds]),
  )
    .select('id', 'email', 'invitedBy')
    .all();
}

export async function lockInvitationRecipient(
  transaction: PrismaTransactionClient,
  canonicalEmail: string,
): Promise<void> {
  await identityRows(
    transaction,
    `SELECT true AS locked
       FROM pg_advisory_xact_lock(hashtextextended('invitation-recipient:' || $1::text, 0))`,
    [canonicalEmail],
    { locked: 'pg/bool@1' },
  );
}

export async function eraseAccountInvitations(
  transaction: PrismaTransactionClient,
  emails: readonly string[],
): Promise<number> {
  return transaction.orm.public.OrganizationInvitation.where((f) =>
    f.email.in([...emails]),
  ).deleteAndCount();
}
