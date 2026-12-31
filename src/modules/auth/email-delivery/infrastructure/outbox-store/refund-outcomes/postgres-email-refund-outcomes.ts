import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { EmailRefundUnresolvedAgeSample } from '@/modules/auth/email-delivery/infrastructure/metrics/email-refund-outcomes-metric';
import {
  type AuthSqlClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';

const EMAIL_REFUND_UNRESOLVED_AGE_SQL = [
  "SELECT CASE WHEN kind = ANY($2::text[]) THEN kind ELSE 'unknown' END AS kind,",
  '       GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz - min(last_attempt_at))))::float8 AS oldest_age_seconds',
  'FROM email_delivery_requests',
  "WHERE status = 'queued'",
  '  AND refund_intent IS NOT NULL',
  '  AND refund_committed_at IS NULL',
  'GROUP BY 1',
].join('\n');

export async function readEmailRefundUnresolvedAge(
  client: AuthSqlClient,
  input: { readonly now: Date; readonly kinds: readonly EmailDeliveryKind[] },
): Promise<readonly EmailRefundUnresolvedAgeSample[]> {
  const rows = await authQueryRows<{
    readonly kind: string;
    readonly oldest_age_seconds: number;
  }>(client, EMAIL_REFUND_UNRESOLVED_AGE_SQL, [input.now, input.kinds], {
    kind: 'pg/text@1',
    oldest_age_seconds: 'pg/float8@1',
  });
  return rows.map(({ kind, oldest_age_seconds: oldestAgeSeconds }) => ({
    kind,
    oldestAgeSeconds,
  }));
}
