import {
  type ClaimEmailDeliveryRequestsInput,
  type ClaimedFailureReport,
  type EmailDeliveryCancelReason,
  type EmailDeliveryErrorCode,
  type EmailDeliveryKind,
  type EmailDeliveryRequestRecord,
  type EmailDeliveryRequestWriterPort,
  type EmailDeliveryTransaction,
  type InsertEmailDeliveryRequestInput,
  type SettleStaleEmailDeliveryRequestsInput,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { EmailDispatchAttemptOutcomePort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import type { AuthSqlClient } from '@/modules/auth/shared/infrastructure/persistence/auth-prisma';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

import {
  type EmailDeliveryBacklogRow,
  EmailDeliveryRequestAuditReads,
} from './email-delivery-request-audit-reads';
import { EmailDeliveryRequestMutations } from './email-delivery-request-mutations';
import { EmailDeliveryRequestQueue } from './email-delivery-request-queue';

export type { EmailDeliveryBacklogRow };

export class PostgresEmailDeliveryRequestRepository
  implements EmailDeliveryRequestWriterPort
{
  private readonly queue: EmailDeliveryRequestQueue;
  private readonly mutations = new EmailDeliveryRequestMutations();
  private readonly auditReads: EmailDeliveryRequestAuditReads;

  constructor(emailOutboxSecrets?: EmailOutboxRuntimeSecrets) {
    this.queue = new EmailDeliveryRequestQueue(emailOutboxSecrets);
    this.auditReads = new EmailDeliveryRequestAuditReads(emailOutboxSecrets);
  }

  async hasUnavailableUndeliverableListing(
    client: AuthSqlClient,
  ): Promise<boolean> {
    return this.auditReads.hasUnavailableUndeliverableListing(client);
  }

  async reserveAuthenticationEmailRecipient(
    transaction: EmailDeliveryTransaction,
    input: { readonly email: string; readonly now: Date },
  ): Promise<boolean> {
    return this.queue.reserveAuthenticationEmailRecipient(transaction, input);
  }

  async insert(
    transaction: EmailDeliveryTransaction,
    input: InsertEmailDeliveryRequestInput,
  ): Promise<void> {
    return this.queue.insert(transaction, input);
  }

  async queuedPayloadCiphertexts(
    transaction: EmailDeliveryTransaction,
    input: { kind: EmailDeliveryKind },
  ): Promise<
    readonly { readonly id: string; readonly payloadCiphertext: string }[]
  > {
    return this.queue.queuedPayloadCiphertexts(transaction, input);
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
    return this.queue.lockQueuedPayloadCiphertexts(transaction, input);
  }

  async replaceQueuedPayloads(
    transaction: EmailDeliveryTransaction,
    input: {
      readonly replacements: readonly {
        readonly id: string;
        readonly payloadCiphertext: string;
      }[];
    },
  ): Promise<void> {
    return this.mutations.replaceQueuedPayloads(transaction, input);
  }

  async cancelQueued(
    transaction: EmailDeliveryTransaction,
    input: {
      ids: readonly string[];
      reason: EmailDeliveryCancelReason;
      cancelledAt: Date;
    },
  ): Promise<void> {
    return this.mutations.cancelQueued(transaction, input);
  }

  async recordFailedAttempt(
    client: AuthSqlClient,
    input: {
      id: string;
      attemptedAt: Date;
      errorCode: EmailDeliveryErrorCode;
      owner: string;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.mutations.recordFailedAttempt(client, input);
  }

  async reserveAttempt(
    client: AuthSqlClient,
    input: Parameters<EmailDispatchAttemptOutcomePort['reserveAttempt']>[0],
  ): ReturnType<EmailDispatchAttemptOutcomePort['reserveAttempt']> {
    return this.queue.reserveAttempt(client, input);
  }

  async markProviderAccepted(
    client: AuthSqlClient,
    input: {
      id: string;
      attemptedAt: Date;
      owner: string;
      providerMessageId?: string;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.mutations.markProviderAccepted(client, input);
  }

  async markFailed(
    client: AuthSqlClient,
    input: Parameters<EmailDispatchAttemptOutcomePort['markFailed']>[0] & {
      readonly failedAt: Date;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.mutations.markFailed(client, input);
  }

  async failExhausted(
    client: AuthSqlClient,
    input: { at: Date },
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    return this.mutations.failExhausted(client, input);
  }

  async markCancelled(
    client: AuthSqlClient,
    input: {
      id: string;
      cancelledAt: Date;
      reason: EmailDeliveryCancelReason;
      owner: string;
    },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.mutations.markCancelled(client, input);
  }

  async releaseDeferred(
    client: AuthSqlClient,
    input: { id: string; owner: string; retryAt: Date },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.mutations.releaseDeferred(client, input);
  }

  async settleStale(
    client: AuthSqlClient,
    input: SettleStaleEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    return this.mutations.settleStale(client, input);
  }

  async backlog(
    client: AuthSqlClient,
    input: { now: Date },
  ): Promise<readonly EmailDeliveryBacklogRow[]> {
    return this.auditReads.backlog(client, input);
  }

  async claim(
    client: Parameters<EmailDeliveryRequestQueue['claim']>[0],
    input: ClaimEmailDeliveryRequestsInput,
  ): Promise<readonly EmailDeliveryRequestRecord[]> {
    return this.queue.claim(client, input);
  }

  async claimUnreportedFailures(
    client: AuthSqlClient,
    input: { limit: number; now: Date; leaseMs: number },
  ): Promise<readonly ClaimedFailureReport[]> {
    return this.queue.claimUnreportedFailures(client, input);
  }

  async markFailureReported(
    client: AuthSqlClient,
    input: { id: string; claim: Date; reportedAt: Date },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.mutations.markFailureReported(client, input);
  }

  async releaseFailureNotification(
    client: AuthSqlClient,
    input: { id: string; claim: Date },
  ): Promise<EmailDeliveryRequestRecord> {
    return this.mutations.releaseFailureNotification(client, input);
  }
}
