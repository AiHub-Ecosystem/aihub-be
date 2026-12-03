import type { EmailAttemptReservation } from '@/modules/auth/email-delivery/application/email-dispatch-store.port';
import {
  UNDELIVERABLE_RECIPIENT_PURPOSE,
  fingerprintAddresses,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import {
  type AuthSqlClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

/**
 * Spends one dispatch attempt unless the recipient has an open listing under
 * any key version the keyring retains, in one statement: that statement is
 * where a listing and a send are ordered (ADR-0219). A listing whose key
 * version was dropped is invisible here; re-fingerprinting before retirement is
 * the list writer's job.
 *
 * `blocked` is reported only for a row this owner could otherwise reserve, so a
 * lost lease or a spent attempt cap reads as `not_reservable` whatever the list
 * holds.
 */
const RESERVE_SQL = `
  WITH listed AS (
    SELECT EXISTS (
      SELECT 1 FROM undeliverable_recipients listing
      WHERE listing.removed_at IS NULL
        AND (listing.key_version, listing.address_hmac) IN (
          SELECT * FROM unnest($4::text[], $5::text[])
        )
    ) AS blocked
  ),
  reservable AS (
    SELECT id FROM email_delivery_requests
    WHERE id = $1 AND status = 'queued' AND lease_owner = $2 AND attempts < 3
  ),
  reserved AS (
    UPDATE email_delivery_requests
    SET attempts = attempts + 1, last_attempt_at = $3
    WHERE id IN (SELECT id FROM reservable)
      AND NOT (SELECT blocked FROM listed)
    RETURNING id
  )
  SELECT EXISTS (SELECT 1 FROM reserved) AS reserved,
         (SELECT blocked FROM listed)
           AND EXISTS (SELECT 1 FROM reservable) AS blocked`;

export async function reserveAttemptUnlessUndeliverable(
  client: AuthSqlClient,
  secrets: EmailOutboxRuntimeSecrets | undefined,
  input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly owner: string;
    readonly recipient: string;
  },
): Promise<EmailAttemptReservation | 'not_reservable'> {
  // Every enqueue path stores the canonical address (ADR-0124), so the stored
  // recipient is fingerprinted as it is. Throws without a keyring, so an
  // unreadable list never reads as empty.
  const fingerprints = fingerprintAddresses(
    input.recipient,
    secrets,
    UNDELIVERABLE_RECIPIENT_PURPOSE,
  );
  const rows = await authQueryRows<{
    readonly blocked: boolean;
    readonly reserved: boolean;
  }>(client, RESERVE_SQL, [
    input.id,
    input.owner,
    input.attemptedAt,
    fingerprints.map(({ keyVersion }) => keyVersion),
    fingerprints.map(({ addressHmac }) => addressHmac),
  ]);
  const row = rows[0];
  if (row?.reserved === true) return 'reserved';
  if (row?.blocked === true) return 'recipient_undeliverable';
  return 'not_reservable';
}
