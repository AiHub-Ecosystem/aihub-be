import type { Pool, PoolClient } from 'pg';
import { ulid } from 'ulid';

import {
  UNDELIVERABLE_RECIPIENT_PURPOSE,
  fingerprintAddresses,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

/**
 * Lists `address` as an Undeliverable Recipient under the keyring's current
 * version, the way the provider-event receiver (#2239) will. Returns the
 * listing's id.
 */
export async function listUndeliverableRecipient(
  db: Pool | PoolClient,
  address: string,
  secrets: EmailOutboxRuntimeSecrets,
  at: Date,
): Promise<string> {
  const fingerprint = fingerprintAddresses(
    address,
    secrets,
    UNDELIVERABLE_RECIPIENT_PURPOSE,
  ).find(({ keyVersion }) => keyVersion === secrets.currentKeyId);
  if (fingerprint === undefined) throw new Error('no current key version');
  const id = `urc_${ulid()}`;
  await db.query(
    `INSERT INTO undeliverable_recipients (
       id, key_version, address_hmac, address_ciphertext, reason,
       first_event_at, last_event_at, event_count, created_at
     ) VALUES ($1, $2, $3, 'sealed-address', 'hard_bounce', $4, $4, 1, $4)`,
    [id, fingerprint.keyVersion, fingerprint.addressHmac, at],
  );
  return id;
}
