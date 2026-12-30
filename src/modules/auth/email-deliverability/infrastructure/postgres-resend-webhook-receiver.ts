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
  lockUndeliverableRecipientFingerprints,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import { EnvelopeCipher } from '@/modules/auth/shared/infrastructure/envelope-cipher';
import {
  type AuthRepositoryClient,
  authQueryRows,
  authTransaction,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import { param } from '@/modules/persistence/persistence.module';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import {
  recordResendWebhookClassification,
  recordResendWebhookValid,
} from './resend-webhook-metrics';
import { UNDELIVERABLE_RECIPIENT_ADDRESS_CIPHER_MESSAGES } from './undeliverable-recipient-address-cipher';

export class PostgresResendWebhookReceiver
  implements ResendWebhookReceiverPort
{
  constructor(
    private readonly client: AuthRepositoryClient,
    private readonly emailOutboxSecrets: EmailOutboxRuntimeSecrets | undefined,
    private readonly newListingId: (now: Date) => string,
    private readonly recordClassification: (
      classification: 'hard_bounce' | 'complaint' | 'unmatched',
    ) => void = recordResendWebhookClassification,
  ) {}

  async receive(input: ResendWebhookEventInput): Promise<void> {
    const classifications: Array<'hard_bounce' | 'complaint' | 'unmatched'> =
      [];
    const insertState = { insertedNewEvent: false };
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
            input.emailId ?? param(null, { codecId: 'pg/text@1' }),
            input.eventType,
            input.bounceType ?? param(null, { codecId: 'pg/text@1' }),
            input.occurredAt ??
              param(null, { codecId: 'pg/timestamptz-date@1' }),
            input.receivedAt,
          ],
          { svix_id: 'pg/text@1' },
        );
        if (inserted.length === 0) return;
        insertState.insertedNewEvent = true;

        const reason = undeliverableReason(input);
        if (reason === undefined || input.recipient === undefined) return;
        classifications.push(reason);
        if (input.emailId === undefined) {
          classifications.push('unmatched');
        } else {
          const matchingRequest = await authQueryRows<{ readonly id: string }>(
            transaction,
            'SELECT id FROM email_delivery_requests WHERE provider_message_id = $1 LIMIT 1',
            [input.emailId],
            { id: 'pg/text@1' },
          );
          if (matchingRequest.length === 0) classifications.push('unmatched');
        }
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
        await lockUndeliverableRecipientFingerprints(transaction, fingerprints);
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
          { id: 'pg/text@1' },
        );
        const addressCiphertext = new EnvelopeCipher(
          this.emailOutboxSecrets,
          'self-describing',
          'v1',
          UNDELIVERABLE_RECIPIENT_ADDRESS_CIPHER_MESSAGES,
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
      if (insertState.insertedNewEvent) recordResendWebhookValid();
      for (const classification of classifications) {
        this.recordClassification(classification);
      }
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

  async prune(now: Date): Promise<number> {
    let deleted = 0;
    for (
      let batch = 0;
      batch < RESEND_WEBHOOK_EVENT_PRUNE_MAX_BATCHES;
      batch += 1
    ) {
      const rows = await pruneResendWebhookEvents(this.client, now);
      deleted += rows;
      if (rows < RESEND_WEBHOOK_EVENT_PRUNE_BATCH_SIZE) break;
    }
    return deleted;
  }

  async pruneClosedRecipients(now: Date): Promise<number> {
    return pruneClosedUndeliverableRecipients(this.client, now);
  }
}

export async function pruneResendWebhookEvents(
  client: AuthRepositoryClient,
  now: Date,
  batchSize = RESEND_WEBHOOK_EVENT_PRUNE_BATCH_SIZE,
): Promise<number> {
  const rows = await authQueryRows<{ readonly svix_id: string }>(
    client,
    RESEND_WEBHOOK_EVENT_PRUNE_SQL,
    [now, batchSize],
    { svix_id: 'pg/text@1' },
  );
  return rows.length;
}

export const RESEND_WEBHOOK_EVENT_PRUNE_SQL = `
  WITH candidates AS MATERIALIZED (
    SELECT event.svix_id
    FROM resend_webhook_events event
    WHERE event.received_at <= $1::timestamptz - INTERVAL '30 days'
       OR (
         event.received_at <= $1::timestamptz - INTERVAL '7 days'
         AND NOT EXISTS (
           SELECT 1 FROM email_delivery_requests request
           WHERE request.provider_message_id = event.email_id
         )
       )
    ORDER BY event.received_at, event.svix_id
    LIMIT $2
    FOR UPDATE OF event SKIP LOCKED
  )
  DELETE FROM resend_webhook_events event
  USING candidates
  WHERE event.svix_id = candidates.svix_id
    AND (
      event.received_at <= $1::timestamptz - INTERVAL '30 days'
      OR (
        event.received_at <= $1::timestamptz - INTERVAL '7 days'
        AND NOT EXISTS (
          SELECT 1 FROM email_delivery_requests request
          WHERE request.provider_message_id = event.email_id
        )
      )
    )
  RETURNING event.svix_id
`;

export const RESEND_WEBHOOK_EVENT_PRUNE_BATCH_SIZE = 500;
// The runtime pool bounds each statement at 4 s; this caps the whole pass.
export const RESEND_WEBHOOK_EVENT_PRUNE_MAX_BATCHES = 100;

export async function pruneClosedUndeliverableRecipients(
  client: AuthRepositoryClient,
  now: Date,
): Promise<number> {
  const rows = await authQueryRows<{ readonly id: string }>(
    client,
    `WITH doomed AS (
       SELECT id FROM undeliverable_recipients
       WHERE removed_at IS NOT NULL
         AND removed_at <= $1::timestamptz - INTERVAL '1 year'
       ORDER BY removed_at, id
       LIMIT 5000
     )
     DELETE FROM undeliverable_recipients listing
     USING doomed
     WHERE listing.id = doomed.id
     RETURNING listing.id`,
    [now],
    { id: 'pg/text@1' },
  );
  return rows.length;
}
