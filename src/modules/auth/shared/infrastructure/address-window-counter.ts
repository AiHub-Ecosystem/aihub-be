import { createHmac, hkdfSync } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { asDateOrIso } from '@/common/postgres/row-readers';

import {
  type AuthSqlClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

/**
 * Two durable counters are keyed by the normalized email address rather than by
 * the caller: the authentication-email recipient ceiling (ADR-0096) and the
 * registration attempt count (ADR-0178). Both keep the address only as a
 * versioned, domain-separated HMAC from the retained Email Outbox keyring, in a
 * fixed 24-hour window.
 *
 * The fingerprint and the retention rules live here, once, because a key
 * version that is dropped from the keyring makes both counters fail open in the
 * same way, and the boot gate has to see either table's live windows.
 */

export interface AuthAddressFingerprint {
  readonly keyVersion: string;
  readonly addressHmac: string;
}

/** The purpose that separates one counter's fingerprints from another's. */
export interface AddressFingerprintPurpose {
  readonly salt: string;
  readonly infoPrefix: string;
}

export const AUTH_EMAIL_RECIPIENT_PURPOSE: AddressFingerprintPurpose = {
  salt: 'aihub-auth-email-recipient-rate-limit-v1',
  infoPrefix: 'recipient-address',
};

export const REGISTRATION_ATTEMPT_PURPOSE: AddressFingerprintPurpose = {
  salt: 'aihub-auth-registration-attempt-count-v1',
  infoPrefix: 'registration-address',
};

/**
 * The Undeliverable Recipient List (#384). Unlike the counters below its rows
 * do not expire, so it is not one of `ADDRESS_COUNTER_TABLES`: re-fingerprinting
 * a listing before its key version is dropped belongs to the list's writer.
 */
export const UNDELIVERABLE_RECIPIENT_PURPOSE: AddressFingerprintPurpose = {
  salt: 'aihub-auth-undeliverable-recipient-v1',
  infoPrefix: 'undeliverable-recipient',
};

/** Every table whose rows a dropped key version would make invisible. */
const ADDRESS_COUNTER_TABLES = [
  'auth_email_recipient_rate_limits',
  'auth_registration_attempt_counters',
] as const;

export const ADDRESS_COUNTER_WINDOW_MS = 24 * 60 * 60 * 1000;
export const ADDRESS_COUNTER_PRUNE_BATCH_SIZE = 1_000;
export const ADDRESS_COUNTER_PRUNE_MAX_BATCHES = 1_000;

/**
 * The advisory lock key serializing one address across every retained
 * fingerprint, shared by the webhook receiver and the rekey writer so both
 * acquire in the same sorted order and cannot deadlock. The order is by UTF-16
 * code unit, not locale collation, so every process sorts it identically.
 */
export function undeliverableRecipientLockKey(
  fingerprint: AuthAddressFingerprint,
): string {
  return `undeliverable-recipient:${fingerprint.keyVersion}:${fingerprint.addressHmac}`;
}

/** Orders fingerprints by the same key and comparison the lock acquisition uses. */
export function compareUndeliverableRecipientFingerprints(
  left: AuthAddressFingerprint,
  right: AuthAddressFingerprint,
): number {
  const one = `${left.keyVersion}:${left.addressHmac}`;
  const other = `${right.keyVersion}:${right.addressHmac}`;
  return one < other ? -1 : one > other ? 1 : 0;
}

export async function lockUndeliverableRecipientFingerprints(
  client: AuthSqlClient,
  fingerprints: readonly AuthAddressFingerprint[],
): Promise<void> {
  const sorted = [...fingerprints].sort(
    compareUndeliverableRecipientFingerprints,
  );
  for (const fingerprint of sorted) {
    await authQueryRows(
      client,
      'WITH lock AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) SELECT 1 AS locked FROM lock',
      [undeliverableRecipientLockKey(fingerprint)],
      { locked: 'pg/int4@1' },
    );
  }
}

export function fingerprintAddresses(
  address: string,
  secrets: EmailOutboxRuntimeSecrets | undefined,
  purpose: AddressFingerprintPurpose,
): readonly AuthAddressFingerprint[] {
  if (secrets === undefined) {
    throw internalError(
      'authentication address counter keyring is unavailable',
    );
  }
  return Object.entries(secrets.keys)
    .map(([keyVersion, encodedKey]) => {
      const masterKey = Buffer.from(encodedKey, 'base64');
      if (masterKey.length !== 32) {
        throw internalError('authentication address counter key is invalid');
      }
      const key = Buffer.from(
        hkdfSync(
          'sha256',
          masterKey,
          purpose.salt,
          `${purpose.infoPrefix}:${keyVersion}`,
          32,
        ),
      );
      return {
        keyVersion,
        addressHmac: createHmac('sha256', key)
          .update(address, 'utf8')
          .digest('hex'),
      };
    })
    .sort(compareUndeliverableRecipientFingerprints);
}

/** The key versions the keyring retains for the held-listing check. */
export function loadedKeyVersions(
  secrets: EmailOutboxRuntimeSecrets,
): readonly string[] {
  return Object.keys(secrets.keys);
}

/** The fingerprint of the key version new windows are written under. */
/**
 * A keyring that dropped a version its counters still depend on (#1130).
 * Pruning such a version makes its windows invisible to every reservation
 * written under it, which resets them: for the recipient ceiling that is the
 * one consumer where early key removal fails open.
 */
export class RetiredKeyVersionLiveError extends Error {
  constructor(detail: string) {
    super(
      `email outbox keyring no longer retains key versions with live authentication-email recipient or registration-attempt counter windows: ${detail}. Keep every retired version in the keyring until its windows expire, or wait for the expiry before pruning (ADR-0096, #1130).`,
    );
    this.name = 'RetiredKeyVersionLiveError';
  }
}

/** A counter row whose `expires_at` could not be read as a date. */
function counterDate(value: Date | string): Date {
  const date = asDateOrIso(value);
  if (date === undefined) {
    throw internalError('authentication address counter is invalid');
  }
  return date;
}

/**
 * Boot gate for the ADR-0096 retention invariant, over every address counter.
 * Refusing to boot names the versions, so an operator sees it instead of
 * discovering later that a counter silently restarted.
 */
export async function assertRetainedKeyVersionsCoverLiveWindows(
  client: AuthSqlClient,
  secrets: EmailOutboxRuntimeSecrets | undefined,
  now: Date,
): Promise<void> {
  const retired: { keyVersion: string; expiresAt: Date }[] = [];
  for (const table of ADDRESS_COUNTER_TABLES) {
    const rows = await authQueryRows<{
      readonly key_version: string;
      readonly expires_at: Date | string;
    }>(
      client,
      `SELECT key_version, max(expires_at) AS expires_at
       FROM ${table}
       WHERE expires_at > $1
       GROUP BY key_version`,
      [now],
      {
        key_version: 'pg/text@1',
        expires_at: 'pg/timestamptz-date@1',
      },
    );
    retired.push(
      ...rows.map((row) => ({
        keyVersion: row.key_version,
        expiresAt: counterDate(row.expires_at),
      })),
    );
  }
  const retained = new Set(Object.keys(secrets?.keys ?? {}));
  const live = retired.filter(({ keyVersion }) => !retained.has(keyVersion));
  if (live.length > 0) {
    throw new RetiredKeyVersionLiveError(
      live
        .map(
          ({ keyVersion, expiresAt }) =>
            `${keyVersion} (windows live until ${expiresAt.toISOString()})`,
        )
        .join(', '),
    );
  }
}

/**
 * Deletes expired windows of both counters in bounded, skip-locked batches, so
 * a large expiry burst cannot lock a whole table or buffer every row at once.
 */
export async function pruneExpiredAddressCounterWindows(
  client: AuthSqlClient,
  now: Date,
): Promise<number> {
  let pruned = 0;
  for (const table of ADDRESS_COUNTER_TABLES) {
    for (let batch = 0; batch < ADDRESS_COUNTER_PRUNE_MAX_BATCHES; batch += 1) {
      const rows = await authQueryRows<{ readonly key_version: string }>(
        client,
        `WITH expired AS MATERIALIZED (
           SELECT key_version, address_hmac
           FROM ${table}
           WHERE expires_at <= $1
           LIMIT $2
           FOR UPDATE SKIP LOCKED
         )
         DELETE FROM ${table} AS counter
         USING expired
         WHERE counter.key_version = expired.key_version
           AND counter.address_hmac = expired.address_hmac
         RETURNING counter.key_version`,
        [now, ADDRESS_COUNTER_PRUNE_BATCH_SIZE],
        { key_version: 'pg/text@1' },
      );
      pruned += rows.length;
      if (rows.length < ADDRESS_COUNTER_PRUNE_BATCH_SIZE) break;
    }
  }
  return pruned;
}
