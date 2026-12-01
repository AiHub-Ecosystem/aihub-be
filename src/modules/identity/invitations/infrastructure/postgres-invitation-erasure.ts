import { identityRows } from '@/modules/identity/shared/infrastructure/postgres-identity.client';
import type { Prisma } from '@prisma-client/client';

export function findInvitationCredentials(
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

export async function redactAccountAuditLabels(
  transaction: Prisma.TransactionClient,
  emails: readonly string[],
  userAccountId: string,
): Promise<number> {
  // Revoke and acceptance can append audit events while holding an invitation lock.
  await identityRows(
    transaction,
    `SELECT id FROM organization_invitations
     WHERE email = ANY($1::text[]) ORDER BY id FOR UPDATE`,
    [emails],
  );
  return transaction.$executeRawUnsafe(
    `UPDATE organization_audit_events AS event SET target_label = NULL
     WHERE event.target_label IS NOT NULL
       AND ((event.target_type = 'membership' AND event.target_id = $2)
         OR (event.target_type = 'invitation' AND EXISTS (
           SELECT 1 FROM organization_invitations AS invitation
           WHERE invitation.email = ANY($1::text[])
             AND invitation.organization_id = event.organization_id
             AND invitation.id = event.target_id
         )))`,
    emails,
    userAccountId,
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
