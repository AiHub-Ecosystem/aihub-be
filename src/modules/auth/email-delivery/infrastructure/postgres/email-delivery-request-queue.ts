import {
  type ClaimEmailDeliveryRequestsInput,
  type ClaimedFailureReport,
  EMAIL_DELIVERY_KINDS,
  type EmailDeliveryKind,
  type EmailDeliveryRequestRecord,
  type EmailDeliveryTransaction,
  type InsertEmailDeliveryRequestInput,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { EmailDispatchAttemptOutcomePort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import { reserveAuthenticationEmailRecipient } from '@/modules/auth/email-delivery/infrastructure/auth-email-recipient-limit';
import { claimEmailDeliveryRequests } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-claim';
import {
  emailDeliveryStoreError,
  toKnownRecords,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-request-records';
import { EMAIL_DELIVERY_WAL_MESSAGE_PREFIX } from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-delivery-wal.constants';
import {
  CLAIM_UNREPORTED_FAILURES_SQL,
  withFailureClaims,
} from '@/modules/auth/email-delivery/infrastructure/outbox-store/email-failure-report-claim';
import { reserveAttemptUnlessUndeliverable } from '@/modules/auth/email-delivery/infrastructure/outbox-store/undeliverable-recipient-gate';
import {
  type AuthSqlClient,
  authQueryRows,
} from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import { EMAIL_DELIVERY_REQUEST_ROW_CODECS } from './email-delivery-request-row-codecs';
import { emailDeliveryTransactionClient } from './email-delivery-transaction';

export class EmailDeliveryRequestQueue {
  constructor(
    private readonly emailOutboxSecrets?: EmailOutboxRuntimeSecrets,
  ) {}

  async reserveAuthenticationEmailRecipient(
    transaction: EmailDeliveryTransaction,
    input: { readonly email: string; readonly now: Date },
  ): Promise<boolean> {
    return reserveAuthenticationEmailRecipient(
      emailDeliveryTransactionClient(transaction),
      this.emailOutboxSecrets,
      input,
    );
  }

  async insert(
    transaction: EmailDeliveryTransaction,
    input: InsertEmailDeliveryRequestInput,
  ): Promise<void> {
    const client = emailDeliveryTransactionClient(transaction);
    await client.orm.public.EmailDeliveryRequest.create({
      id: input.id,
      kind: input.kind,
      status: 'queued',
      payloadCiphertext: input.payloadCiphertext,
      createdAt: input.createdAt,
      credentialId: input.credentialId ?? null,
      userAccountId: input.userAccountId ?? null,
      ...(input.kind === 'organization_invite_email'
        ? {
            organizationId: input.organizationId,
            inviterId: input.inviterId,
          }
        : {}),
    });
    await authQueryRows(
      client,
      'SELECT pg_logical_emit_message($1, $2, $3)::text',
      [true, EMAIL_DELIVERY_WAL_MESSAGE_PREFIX, input.id],
      { pg_logical_emit_message: 'pg/text@1' },
    );
  }

  async queuedPayloadCiphertexts(
    transaction: EmailDeliveryTransaction,
    input: { kind: EmailDeliveryKind },
  ): Promise<
    readonly { readonly id: string; readonly payloadCiphertext: string }[]
  > {
    const client = emailDeliveryTransactionClient(transaction);
    const rows = await client.orm.public.EmailDeliveryRequest.where({
      kind: input.kind,
      status: 'queued',
      leaseOwner: null,
    })
      .select('id', 'payloadCiphertext')
      .all();
    return rows.flatMap((row) =>
      row.payloadCiphertext === null
        ? []
        : [{ id: row.id, payloadCiphertext: row.payloadCiphertext }],
    );
  }

  async lockQueuedPayloadCiphertexts(
    transaction: EmailDeliveryTransaction,
    input: {
      readonly kind: EmailDeliveryKind;
      readonly ids: readonly string[];
    },
  ): Promise<
    readonly { readonly id: string; readonly payloadCiphertext: string }[]
  > {
    if (input.ids.length === 0) return [];
    const client = emailDeliveryTransactionClient(transaction);
    const locked: { id: string; payloadCiphertext: string }[] = [];
    // One row at a time in id order: concurrent withdrawals of overlapping
    // sets then wait on the same predecessor instead of deadlocking.
    for (const id of [...new Set(input.ids)].sort()) {
      const rows = await authQueryRows<{
        id: string;
        payloadCiphertext: string;
      }>(
        client,
        `SELECT id, payload_ciphertext AS "payloadCiphertext"
         FROM email_delivery_requests
         WHERE kind = $1
           AND id = $2
           AND status = 'queued'
           AND lease_owner IS NULL
           AND payload_ciphertext IS NOT NULL
         FOR UPDATE`,
        [input.kind, id],
        { id: 'pg/text@1', payloadCiphertext: 'pg/text@1' },
      );
      const row = rows[0];
      if (row !== undefined) {
        locked.push({
          id: row.id,
          payloadCiphertext: row.payloadCiphertext,
        });
      }
    }
    return locked;
  }

  async reserveAttempt(
    client: AuthSqlClient,
    input: Parameters<EmailDispatchAttemptOutcomePort['reserveAttempt']>[0],
  ): ReturnType<EmailDispatchAttemptOutcomePort['reserveAttempt']> {
    // One attempt, taken before the provider is called. `attempts < 3` is what
    // makes the cap hard rather than advisory: once the third reservation has
    // committed no further claim can match this row. Renewal protects the
    // handoff; a process that dies here releases it by lapsing.
    const result = await reserveAttemptUnlessUndeliverable(
      client,
      this.emailOutboxSecrets,
      input,
    );
    if (result === 'not_reservable') {
      throw emailDeliveryStoreError(
        'Email delivery request is not in a queued state',
      );
    }
    return result;
  }

  async claim(
    client: Parameters<typeof claimEmailDeliveryRequests>[0],
    input: ClaimEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    return claimEmailDeliveryRequests(client, input, toKnownRecords);
  }

  async claimUnreportedFailures(
    client: AuthSqlClient,
    input: { limit: number; now: Date; leaseMs: number },
  ): Promise<readonly ClaimedFailureReport[]> {
    const rows = await authQueryRows(
      client,
      CLAIM_UNREPORTED_FAILURES_SQL,
      [
        input.limit,
        input.now,
        new Date(input.now.getTime() + input.leaseMs),
        EMAIL_DELIVERY_KINDS,
      ],
      {
        ...EMAIL_DELIVERY_REQUEST_ROW_CODECS,
        completedAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
        claim: 'pg/timestamptz-date@1',
      },
    );
    return withFailureClaims(rows, toKnownRecords(rows));
  }
}
