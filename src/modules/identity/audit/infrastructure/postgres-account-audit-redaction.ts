import type { Prisma } from '@prisma-client/client';

// Locks and both UPDATEs run inside the SECURITY DEFINER function: the runtime
// role holds no UPDATE on organization_audit_events, so it cannot lock or
// redact the rows itself (#298).
export async function redactAccountAudit(
  transaction: Prisma.TransactionClient,
  emails: readonly string[],
  userAccountId: string,
): Promise<number> {
  const rows = await transaction.$queryRaw<{ redacted_count: number }[]>`
    SELECT public.redact_account_audit_events(${emails}::text[], ${userAccountId}) AS redacted_count
  `;
  return rows[0]?.redacted_count ?? 0;
}
