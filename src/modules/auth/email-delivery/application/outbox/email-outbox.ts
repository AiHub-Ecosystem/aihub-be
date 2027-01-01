import type { IdMinter } from '@/common/ids/prefixed-id';
import { EMAIL_KIND_POLICIES } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import type {
  EmailDeliveryCancelReason,
  EmailDeliveryKind,
  EmailDeliveryRequestWriterPort,
  EmailDeliveryTransaction,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type { AdmitEmailRequestPort } from '@/modules/auth/email-delivery/application/ports/email-outbox-backpressure.port';
import type {
  EmailDeliveryPayloadByKind,
  EmailOutboxPort,
  QueueEmailDeliveryRequestInput,
} from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import type { EmailPayloadCipherPort } from '@/modules/auth/email-delivery/application/ports/email-payload-cipher.port';

export class EmailOutbox implements EmailOutboxPort {
  constructor(
    private readonly requests: EmailDeliveryRequestWriterPort,
    private readonly cipher: EmailPayloadCipherPort,
    private readonly newId: IdMinter,
    private readonly backpressure: AdmitEmailRequestPort,
  ) {}

  async withAdmission<T>(
    kind: Parameters<AdmitEmailRequestPort['admit']>[0],
    operation: () => Promise<T>,
  ): Promise<T> {
    await this.backpressure.admit(kind);
    return operation();
  }

  async reserveAuthenticationEmailRecipient(
    transaction: EmailDeliveryTransaction,
    input: { readonly email: string; readonly now: Date },
  ): Promise<boolean> {
    return this.requests.reserveAuthenticationEmailRecipient(
      transaction,
      input,
    );
  }

  async queue(
    transaction: EmailDeliveryTransaction,
    input: QueueEmailDeliveryRequestInput,
  ): Promise<string> {
    const id = this.newId(input.createdAt);
    const payloadCiphertext = this.cipher.encrypt(
      JSON.stringify(input.payload),
      { id, kind: input.kind },
    );
    const record = {
      id,
      payloadCiphertext,
      createdAt: input.createdAt,
      ...('credentialId' in input ? { credentialId: input.credentialId } : {}),
      ...('userAccountId' in input
        ? { userAccountId: input.userAccountId }
        : {}),
    };
    if (input.kind === 'organization_invite_email') {
      await this.requests.insert(transaction, {
        ...record,
        kind: input.kind,
        organizationId: input.organizationId,
        inviterId: input.inviterId,
      });
      return id;
    }
    await this.requests.insert(transaction, { ...record, kind: input.kind });
    return id;
  }

  async withdraw<K extends EmailDeliveryKind>(
    transaction: EmailDeliveryTransaction,
    input: {
      readonly kind: K;
      readonly matches: (payload: EmailDeliveryPayloadByKind[K]) => boolean;
      readonly replacement?: (
        payload: EmailDeliveryPayloadByKind[K],
      ) => EmailDeliveryPayloadByKind[K] | undefined;
      readonly reason: EmailDeliveryCancelReason;
      readonly cancelledAt: Date;
    },
  ): Promise<void> {
    const queued = await this.requests.queuedPayloadCiphertexts(transaction, {
      kind: input.kind,
    });
    const handler = EMAIL_KIND_POLICIES[input.kind].handler;
    const ids: string[] = [];
    for (const request of queued) {
      let payload: unknown;
      try {
        payload = JSON.parse(
          this.cipher.decrypt(request.payloadCiphertext, {
            id: request.id,
            kind: input.kind,
          }),
        );
      } catch {
        continue;
      }
      if (
        handler.isPayload(payload) &&
        input.matches(payload as EmailDeliveryPayloadByKind[K])
      ) {
        ids.push(request.id);
      }
    }
    if (input.replacement === undefined) {
      await this.requests.cancelQueued(transaction, {
        ids,
        reason: input.reason,
        cancelledAt: input.cancelledAt,
      });
      return;
    }

    // Re-read the selected rows under lock before rewriting: a concurrent
    // withdrawal may have narrowed the same grouped notice first, and a
    // claimed row must be left to its dispatch.
    const locked = await this.requests.lockQueuedPayloadCiphertexts(
      transaction,
      { kind: input.kind, ids },
    );
    const replacements: {
      id: string;
      payloadCiphertext: string;
    }[] = [];
    const cancelled: string[] = [];
    for (const request of locked) {
      let payload: unknown;
      try {
        payload = JSON.parse(
          this.cipher.decrypt(request.payloadCiphertext, {
            id: request.id,
            kind: input.kind,
          }),
        );
      } catch {
        continue;
      }
      if (
        !handler.isPayload(payload) ||
        !input.matches(payload as EmailDeliveryPayloadByKind[K])
      ) {
        continue;
      }
      const replacement = input.replacement(
        payload as EmailDeliveryPayloadByKind[K],
      );
      if (replacement === undefined) {
        cancelled.push(request.id);
        continue;
      }
      if (JSON.stringify(replacement) === JSON.stringify(payload)) continue;
      replacements.push({
        id: request.id,
        payloadCiphertext: this.cipher.encrypt(JSON.stringify(replacement), {
          id: request.id,
          kind: input.kind,
        }),
      });
    }
    await this.requests.replaceQueuedPayloads(transaction, { replacements });
    await this.requests.cancelQueued(transaction, {
      ids: cancelled,
      reason: input.reason,
      cancelledAt: input.cancelledAt,
    });
  }
}
