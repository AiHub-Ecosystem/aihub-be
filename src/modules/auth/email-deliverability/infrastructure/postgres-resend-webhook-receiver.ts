import { internalError } from '@/common/errors/app-error';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import type {
  ResendWebhookEventInput,
  ResendWebhookEventPurger,
  ResendWebhookReceiverPort,
} from '@/modules/auth/email-deliverability/application/resend-webhook-receiver.port';
import { undeliverableReason } from '@/modules/auth/email-deliverability/application/undeliverable-reason';
import {
  UNDELIVERABLE_RECIPIENT_PURPOSE,
  fingerprintAddresses,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import {
  type AuthRepositoryClient,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/auth-prisma';
import { EnvelopeCipher } from '@/modules/auth/shared/infrastructure/envelope-cipher';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

const ADDRESS_CIPHER_MESSAGES = {
  keyring: 'undeliverable recipient address key material is invalid',
  keyId: 'undeliverable recipient address key id is invalid',
  keyMaterial: 'undeliverable recipient address key material is invalid',
  currentKey: 'undeliverable recipient address key id is invalid',
  missingKeys: 'undeliverable recipient address key material is missing',
  currentNotProvisioned:
    'undeliverable recipient address key id is not provisioned',
  malformed: 'undeliverable recipient address ciphertext is malformed',
  unknownKey: 'undeliverable recipient address key version is unknown',
  unreadable: 'undeliverable recipient address ciphertext is unreadable',
} as const;

export class PostgresResendWebhookReceiver
  implements ResendWebhookReceiverPort
{
  constructor(
    private readonly client: AuthRepositoryClient,
    private readonly emailOutboxSecrets: EmailOutboxRuntimeSecrets | undefined,
    private readonly newListingId: (now: Date) => string,
  ) {}

  async receive(input: ResendWebhookEventInput): Promise<void> {
    try {
      await authTransaction(this.client, async (transaction) => {
        const inserted = await authQueryRows<{ readonly svix_id: string }>(
          transaction,
          `INSERT INTO resend_webhook_events (
             svix_id, email_id, event_type, bounce_type, occurred_at, received_at
           ) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (svix_id) DO NOTHING
           RETURNING svix_id`,
          [
            input.svixId,
            input.emailId ?? null,
            input.eventType,
            input.bounceType ?? null,
            input.occurredAt ?? null,
            input.receivedAt,
          ],
        );
        if (inserted.length === 0) return;

        const reason = undeliverableReason(input);
        if (reason === undefined || input.recipient === undefined) return;
        if (this.emailOutboxSecrets === undefined) {
          throw internalError('email outbox keyring is unavailable');
        }
        const fingerprints = fingerprintAddresses(
          input.recipient,
          this.emailOutboxSecrets,
          UNDELIVERABLE_RECIPIENT_PURPOSE,
        );
        const fingerprint = fingerprints.find(
          ({ keyVersion }) =>
            keyVersion === this.emailOutboxSecrets?.currentKeyId,
        );
        if (fingerprint === undefined) {
          throw internalError(
            'email outbox current key version is unavailable',
          );
        }
        // Every retained key participates so a rotation shares the same address lock.
        for (const retained of fingerprints) {
          await authQueryRows(
            transaction,
            'WITH lock AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) SELECT 1 AS locked FROM lock',
            [
              'undeliverable-recipient:' +
                retained.keyVersion +
                ':' +
                retained.addressHmac,
            ],
          );
        }
        const parameters: string[] = [];
        const clauses = fingerprints.map(({ keyVersion, addressHmac }) => {
          parameters.push(keyVersion, addressHmac);
          return (
            '(key_version = $' +
            (parameters.length - 1) +
            ' AND address_hmac = $' +
            parameters.length +
            ')'
          );
        });
        const active = await authQueryRows<{ readonly id: string }>(
          transaction,
          'SELECT id FROM undeliverable_recipients WHERE removed_at IS NULL AND (' +
            clauses.join(' OR ') +
            ') FOR UPDATE',
          parameters,
        );
        const addressCiphertext = new EnvelopeCipher(
          this.emailOutboxSecrets,
          'self-describing',
          'v1',
          ADDRESS_CIPHER_MESSAGES,
        ).seal(input.recipient);
        const eventAt = input.occurredAt ?? input.receivedAt;
        if (active[0] !== undefined) {
          await authQueryRows(
            transaction,
            `UPDATE undeliverable_recipients
             SET key_version = $2, address_hmac = $3, address_ciphertext = $4,
                 first_event_at = LEAST(first_event_at, $6),
                 last_event_at = GREATEST(last_event_at, $6),
                 event_count = event_count + 1,
                 reason = CASE WHEN $6 < first_event_at THEN $5 ELSE reason END
             WHERE id = $1`,
            [
              active[0].id,
              fingerprint.keyVersion,
              fingerprint.addressHmac,
              addressCiphertext,
              reason,
              eventAt,
            ],
          );
          return;
        }
        await authQueryRows(
          transaction,
          `INSERT INTO undeliverable_recipients (
             id, key_version, address_hmac, address_ciphertext, reason,
             first_event_at, last_event_at, event_count, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $6, 1, $7)
           `,
          [
            this.newListingId(input.receivedAt),
            fingerprint.keyVersion,
            fingerprint.addressHmac,
            addressCiphertext,
            reason,
            eventAt,
            input.receivedAt,
          ],
        );
      });
    } catch (error) {
      throw databaseUnavailableError(
        error,
        'Webhook delivery could not be stored',
      );
    }
  }
}

export class PostgresResendWebhookEventPurger
  implements ResendWebhookEventPurger
{
  constructor(private readonly client: AuthRepositoryClient) {}

  prune(now: Date): Promise<number> {
    return pruneResendWebhookEvents(this.client, now);
  }
}

export async function pruneResendWebhookEvents(
  client: AuthRepositoryClient,
  now: Date,
): Promise<number> {
  const rows = await authQueryRows<{ readonly svix_id: string }>(
    client,
    `DELETE FROM resend_webhook_events event
     WHERE event.received_at <= CASE
       WHEN EXISTS (
         SELECT 1 FROM email_delivery_requests request
         WHERE request.provider_message_id = event.email_id
       ) THEN $1::timestamptz - INTERVAL '30 days'
       ELSE $1::timestamptz - INTERVAL '7 days'
     END
     RETURNING event.svix_id`,
    [now],
  );
  return rows.length;
}
