import type { EmailAttemptReservation } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import {
  UNDELIVERABLE_RECIPIENT_PURPOSE,
  fingerprintAddresses,
  loadedKeyVersions,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import {
  dateValue,
  integerValue,
} from '@/modules/auth/shared/infrastructure/auth-row';
import {
  type AuthSqlClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

// RESERVE_SQL binds fingerprintAddresses' retained versions as $4, never
// interpolating them. An empty keyring gives []: no address can match, and
// `<> ALL ('{}')` makes any active listing hold dispatch.
// HELD_CHECK_SQL binds loadedKeyVersions as $1 with the same empty-keyring hold.
// ponytail: `<> ALL` cannot seek the partial (key_version, address_hmac)
// index, so this scans active listings per reservation; revisit with an
// index-friendly form if the active list grows large.
/** The hold: any active listing under a key version the keyring lacks. */
const heldPredicate = (keyVersionsParam: string): string => `
    SELECT EXISTS (
      SELECT 1 FROM undeliverable_recipients listing
      WHERE listing.removed_at IS NULL
        AND listing.key_version <> ALL (${keyVersionsParam}::text[])
    ) AS held`;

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
  held AS (${heldPredicate('$4')}),
  reservable AS (
    SELECT id FROM email_delivery_requests
    WHERE id = $1 AND status = 'queued' AND lease_owner = $2 AND attempts < 3
      AND (refund_intent IS NULL OR refund_committed_at IS NOT NULL)
  ),
  reserved AS (
    UPDATE email_delivery_requests
    SET attempts = attempts + 1, last_attempt_at = $3,
        reservation_generation = reservation_generation + 1,
        refund_intent = NULL, refund_committed_at = NULL,
        lease_expires_at = GREATEST(lease_expires_at, $6::timestamptz)
    WHERE id IN (SELECT id FROM reservable)
      AND status = 'queued' AND lease_owner = $2 AND attempts < 3
      AND (refund_intent IS NULL OR refund_committed_at IS NOT NULL)
      AND NOT (SELECT blocked FROM listed)
      AND NOT (SELECT held FROM held)
    RETURNING lease_expires_at, reservation_generation
  )
  SELECT (SELECT lease_expires_at FROM reserved) AS "leaseExpiresAt",
         (SELECT reservation_generation FROM reserved) AS "reservationGeneration",
         (SELECT blocked FROM listed)
           AND EXISTS (SELECT 1 FROM reservable) AS blocked,
         (SELECT held FROM held)
           AND EXISTS (SELECT 1 FROM reservable) AS held`;
const HELD_CHECK_SQL = heldPredicate('$1');

/**
 * Spends one dispatch attempt unless the recipient has an open listing under
 * any key version the keyring retains, in one statement: that statement is
 * where a listing and a send are ordered (ADR-0219). The same statement also
 * holds every dispatch while any active listing carries a key version the
 * keyring lacks (ADR-0234): the affected addresses cannot be told apart, so
 * nothing is reserved and nothing is spent, and the row stays queued behind
 * its lease instead of being cancelled. A failed read throws, so an
 * unreadable list never reads as empty either.
 *
 * `blocked` is reported only for a row this owner could otherwise reserve, so a
 * lost lease or a spent attempt cap reads as `not_reservable` whatever the list
 * holds. `held` follows the same rule, so an unknown-version listing held
 * against a lost lease still reads as `not_reservable`.
 */
export async function reserveAttemptUnlessUndeliverable(
  client: AuthSqlClient,
  secrets: EmailOutboxRuntimeSecrets | undefined,
  input: {
    readonly id: string;
    readonly attemptedAt: Date;
    readonly leaseExpiresAt: Date;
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
    readonly held: boolean;
    readonly leaseExpiresAt: unknown;
    readonly reservationGeneration: unknown;
  }>(
    client,
    RESERVE_SQL,
    [
      input.id,
      input.owner,
      input.attemptedAt,
      fingerprints.map(({ keyVersion }) => keyVersion),
      fingerprints.map(({ addressHmac }) => addressHmac),
      input.leaseExpiresAt,
    ],
    {
      leaseExpiresAt: {
        codecId: 'pg/timestamptz-date@1',
        nullable: true,
      },
      reservationGeneration: { codecId: 'pg/int4@1', nullable: true },
      blocked: 'pg/bool@1',
      held: 'pg/bool@1',
    },
  );
  const row = rows[0];
  const leaseExpiresAt =
    row === undefined ? undefined : dateValue(row, 'leaseExpiresAt');
  const reservationGeneration =
    row === undefined ? undefined : integerValue(row, 'reservationGeneration');
  if (leaseExpiresAt !== undefined && reservationGeneration !== undefined)
    return { leaseExpiresAt, reservationGeneration };
  // A matched listing is the stronger answer: it cancels this row durably,
  // while a hold only keeps it queued, so blocked wins when both hold.
  if (row?.blocked === true) return 'recipient_undeliverable';
  if (row?.held === true) return 'held_unavailable_listing';
  return 'not_reservable';
}

export async function hasUnavailableUndeliverableListing(
  client: AuthSqlClient,
  secrets: EmailOutboxRuntimeSecrets,
): Promise<boolean> {
  const rows = await authQueryRows<{ readonly held: boolean }>(
    client,
    HELD_CHECK_SQL,
    [loadedKeyVersions(secrets)],
    { held: 'pg/bool@1' },
  );
  return rows[0]?.held === true;
}
