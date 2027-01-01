import {
  type EmailDeliveryRequestWriterPort,
  type EmailDeliveryTransaction,
  type EmailPayloadCipherPort,
  type InsertEmailDeliveryRequestInput,
  emailDeliveryTransactionBrand,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import { EmailOutbox } from './email-outbox';

const unbrandedTransaction = {};
// @ts-expect-error A plain object is not an EmailDeliveryTransaction.
const invalidTransaction: EmailDeliveryTransaction = unbrandedTransaction;
void invalidTransaction;

const transaction: EmailDeliveryTransaction = {
  [emailDeliveryTransactionBrand]: true,
};
const now = new Date('2026-10-27T00:00:00.000Z');

function harness() {
  const inserted: InsertEmailDeliveryRequestInput[] = [];
  const cancelled: unknown[] = [];
  const replaced: unknown[] = [];
  const contexts: unknown[] = [];
  const writer: EmailDeliveryRequestWriterPort = {
    reserveAuthenticationEmailRecipient: async () => true,
    insert: async (_transaction, input) => {
      inserted.push(input);
    },
    queuedPayloadCiphertexts: async () => [],
    lockQueuedPayloadCiphertexts: async () => [],
    replaceQueuedPayloads: async (_transaction, input) => {
      replaced.push(input);
    },
    cancelQueued: async (_transaction, input) => {
      cancelled.push(input);
    },
  };
  const cipher: EmailPayloadCipherPort = {
    encrypt: (plaintext, context) => {
      contexts.push(context);
      return `sealed:${plaintext}`;
    },
    decrypt: (envelope, context) => {
      contexts.push(context);
      return envelope.slice('sealed:'.length);
    },
  };
  const outbox = new EmailOutbox(writer, cipher, () => 'edr_generated', {
    admit: async () => undefined,
  });
  return { outbox, inserted, cancelled, replaced, contexts, writer };
}

describe('EmailOutbox', () => {
  it('queues a typed payload with one generated id and its authenticated context', async () => {
    const { outbox, inserted, contexts } = harness();
    const payload = {
      email: 'person@example.com',
      token: 'opaque-token',
      expiresAt: '2026-10-28T00:00:00.000Z',
    };

    const id = await outbox.queue(transaction, {
      kind: 'verification_email',
      payload,
      createdAt: now,
      credentialId: '{{SECRET_mbhgnfyp}}',
    });

    expect(id).toBe('edr_generated');
    expect(inserted).toEqual([
      {
        id: 'edr_generated',
        kind: 'verification_email',
        payloadCiphertext: `sealed:${JSON.stringify(payload)}`,
        createdAt: now,
        credentialId: '{{SECRET_mbhgnfyp}}',
      },
    ]);
    expect(contexts).toEqual([
      { id: 'edr_generated', kind: 'verification_email' },
    ]);
  });

  it('withdraws only queued payloads selected after opening them with their row context', async () => {
    const { outbox, cancelled, contexts, writer } = harness();
    const withdrawn = {
      organizationId: 'org_acme',
      userAccountId: 'usr_one',
      apiKeyIds: ['key_old'],
    };
    const current = {
      organizationId: 'org_acme',
      userAccountId: 'usr_two',
      apiKeyIds: ['key_current'],
    };
    writer.queuedPayloadCiphertexts = async () => [
      {
        id: 'edr_withdrawn',
        payloadCiphertext: `sealed:${JSON.stringify(withdrawn)}`,
      },
      {
        id: 'edr_current',
        payloadCiphertext: `sealed:${JSON.stringify(current)}`,
      },
      { id: 'edr_unreadable', payloadCiphertext: 'invalid' },
    ];

    await outbox.withdraw(transaction, {
      kind: 'api_key_near_expiry_notification',
      matches: (payload) => payload.apiKeyIds.includes('key_old'),
      reason: 'not_actionable',
      cancelledAt: now,
    });

    expect(cancelled).toEqual([
      {
        ids: ['edr_withdrawn'],
        reason: 'not_actionable',
        cancelledAt: now,
      },
    ]);
    expect(contexts).toContainEqual({
      id: 'edr_withdrawn',
      kind: 'api_key_near_expiry_notification',
    });
    expect(contexts).toContainEqual({
      id: 'edr_current',
      kind: 'api_key_near_expiry_notification',
    });
  });

  it('keeps the surviving keys of a grouped notice instead of cancelling it', async () => {
    const { outbox, cancelled, replaced, writer } = harness();
    const queued = [
      {
        id: 'edr_grouped',
        payloadCiphertext: `sealed:${JSON.stringify({
          organizationId: 'org_acme',
          userAccountId: 'usr_one',
          apiKeyIds: ['key_old', 'key_current'],
        })}`,
      },
      {
        id: 'edr_only_old',
        payloadCiphertext: `sealed:${JSON.stringify({
          organizationId: 'org_acme',
          userAccountId: 'usr_two',
          apiKeyIds: ['key_old'],
        })}`,
      },
      {
        id: 'edr_unrelated',
        payloadCiphertext: `sealed:${JSON.stringify({
          organizationId: 'org_acme',
          userAccountId: 'usr_three',
          apiKeyIds: ['key_other'],
        })}`,
      },
    ];
    writer.queuedPayloadCiphertexts = async () => queued;
    writer.lockQueuedPayloadCiphertexts = async (_transaction, input) =>
      queued.filter((request) => input.ids.includes(request.id));

    await outbox.withdraw(transaction, {
      kind: 'api_key_near_expiry_notification',
      matches: (payload) => payload.apiKeyIds.includes('key_old'),
      replacement: (payload) => {
        const apiKeyIds = payload.apiKeyIds.filter((id) => id !== 'key_old');
        return apiKeyIds.length === 0 ? undefined : { ...payload, apiKeyIds };
      },
      reason: 'not_actionable',
      cancelledAt: now,
    });

    expect(replaced).toEqual([
      {
        replacements: [
          {
            id: 'edr_grouped',
            payloadCiphertext: `sealed:${JSON.stringify({
              organizationId: 'org_acme',
              userAccountId: 'usr_one',
              apiKeyIds: ['key_current'],
            })}`,
          },
        ],
      },
    ]);
    expect(cancelled).toEqual([
      {
        ids: ['edr_only_old'],
        reason: 'not_actionable',
        cancelledAt: now,
      },
    ]);
  });
});
