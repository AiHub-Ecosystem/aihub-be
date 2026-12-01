import { identityRows } from '@/modules/identity/shared/infrastructure/postgres-identity.client';
import type { Prisma } from '@prisma-client/client';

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

export async function redactInvitationAuditLabels(
  transaction: Prisma.TransactionClient,
  emails: readonly string[],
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
     FROM organization_invitations AS invitation
     WHERE invitation.email = ANY($1::text[])
       AND event.organization_id = invitation.organization_id
       AND event.target_type = 'invitation' AND event.target_id = invitation.id
       AND event.target_label IS NOT NULL`,
    emails,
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
