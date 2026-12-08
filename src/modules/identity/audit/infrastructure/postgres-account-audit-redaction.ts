import { identityRows } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { Prisma } from '@prisma-client/client';

export async function redactAccountAudit(
  transaction: Prisma.TransactionClient,
  emails: readonly string[],
  userAccountId: string,
): Promise<number> {
  // Revoke and acceptance can append audit events while holding an invitation lock.
  if (emails.length > 0) {
    await identityRows(
      transaction,
      `SELECT id FROM organization_invitations
       WHERE email = ANY($1::text[]) ORDER BY id FOR UPDATE`,
      [emails],
    );
  }
  const identifyingTarget = Prisma.sql`
    event.target_label IS NOT NULL
    AND ((event.target_type = 'membership' AND event.target_id = ${userAccountId})
      OR (event.target_type = 'invitation' AND EXISTS (
        SELECT 1 FROM organization_invitations AS invitation
        WHERE invitation.email = ANY(${emails}::text[])
          AND invitation.organization_id = event.organization_id
          AND invitation.id = event.target_id
      )))
  `;
  const transferByAccount = Prisma.sql`
    event.actor_user_account_id = ${userAccountId}
    AND event.action = 'membership.owner_transferred'
    AND jsonb_typeof(event.detail) = 'object'
    AND event.detail ? 'previousOwnerUsername'
  `;
  // Both erasures can touch the same event as actor and target.
  await transaction.$queryRaw`
    SELECT count(*) FROM (
      SELECT event.id FROM organization_audit_events AS event
      WHERE (${identifyingTarget}) OR (${transferByAccount})
      ORDER BY event.id FOR UPDATE
    ) AS locked_events
  `;
  const labels = await transaction.$executeRaw`
    UPDATE organization_audit_events AS event
    SET target_label = NULL
    WHERE ${identifyingTarget}
  `;
  const transferDetails = await transaction.$executeRaw`
    UPDATE organization_audit_events AS event
    SET detail = event.detail - 'previousOwnerUsername'
    WHERE ${transferByAccount}
  `;
  return labels + transferDetails;
}
