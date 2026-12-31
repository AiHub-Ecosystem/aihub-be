import {
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

// Locks and both UPDATEs run inside the SECURITY DEFINER function: the runtime
// role holds no UPDATE on organization_audit_events, so it cannot lock or
// redact the rows itself (#298).

export async function redactAccountAudit(
  transaction: PrismaTransactionClient,
  emails: readonly string[],
  userAccountId: string,
): Promise<number> {
  const rows = await queryRawRows<{ redacted_count: number }>(
    transaction,
    '\n    SELECT public.redact_account_audit_events($1::text[], $2) AS redacted_count\n  ',
    [emails, userAccountId],
    { redacted_count: 'pg/int4@1' },
  );
  return rows[0]?.redacted_count ?? 0;
}
