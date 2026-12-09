import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailDeliveryRequestRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';
import { listUndeliverableRecipient } from './undeliverable-recipient-listing';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';

/**
 * The Undeliverable Recipient check is part of the statement that spends a
 * dispatch attempt (#2237), so that statement is where a listing and a send
 * are ordered: a listing committed before it stops the send, and one still
 * uncommitted when it runs leaves an in-flight call to complete.
 */

const NOW = new Date('2026-12-02T12:00:00.000Z');
const OWNER = 'outbox-instance-a';
const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
const cipher = createEmailPayloadCipher(secrets);

let pool: Pool;
let client: PostgresAuthClient;
let store: PostgresEmailDispatchStore;

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  store = new PostgresEmailDispatchStore(
    client,
    new PostgresEmailDeliveryRequestRepository(secrets),
  );
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
});

/** A queued notice request this instance has claimed. */
async function claimedRequest(): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'api_key_near_expiry_notification';
  await pool.query(
    `INSERT INTO email_delivery_requests (
       id, kind, status, payload_ciphertext, attempts, created_at
     ) VALUES ($1, $2, 'queued', $3, 0, $4)`,
    [id, kind, cipher.encrypt('{}', { id, kind }), NOW],
  );
  const claimed = await store.claim({
    owner: OWNER,
    limit: 1,
    leaseMs: 60_000,
    now: NOW,
    ids: [id],
  });
  expect(claimed.map((row) => row.id)).toEqual([id]);
  return id;
}

const ADDRESS = 'person@example.com';

async function attempts(id: string): Promise<number> {
  const result = await pool.query<{ attempts: number }>(
    'SELECT attempts FROM email_delivery_requests WHERE id = $1',
    [id],
  );
  return result.rows[0]?.attempts ?? -1;
}

function reserve(id: string, recipient: string) {
  return store.reserveAttempt({
    id,
    attemptedAt: NOW,
    leaseExpiresAt: new Date(NOW.getTime() + 60_000),
    owner: OWNER,
    recipient,
  });
}

describe('reserveAttempt and the Undeliverable Recipient List', () => {
  it('spends an attempt for a recipient that is not listed', async () => {
    const id = await claimedRequest();

    await expect(reserve(id, ADDRESS)).resolves.toEqual({
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      reservationGeneration: 1,
    });
    expect(await attempts(id)).toBe(1);
  });

  it('refuses a listed recipient without spending an attempt', async () => {
    const id = await claimedRequest();
    await listUndeliverableRecipient(pool, ADDRESS, secrets, NOW);

    await expect(reserve(id, ADDRESS)).resolves.toBe('recipient_undeliverable');
    expect(await attempts(id)).toBe(0);
  });

  it('reports a lost lease as a lost race even when the recipient is listed', async () => {
    const id = await claimedRequest();
    await listUndeliverableRecipient(pool, ADDRESS, secrets, NOW);

    await expect(
      store.reserveAttempt({
        id,
        attemptedAt: NOW,
        owner: 'outbox-instance-b',
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        recipient: ADDRESS,
      }),
    ).rejects.toThrow('not in a queued state');
  });

  it('lets the send win against a listing that has not committed', async () => {
    const id = await claimedRequest();
    const listing = await pool.connect();
    let committed = false;
    try {
      await listing.query('BEGIN');
      await listUndeliverableRecipient(listing, ADDRESS, secrets, NOW);

      await expect(reserve(id, ADDRESS)).resolves.toEqual({
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        reservationGeneration: 1,
      });

      await listing.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await listing.query('ROLLBACK');
      listing.release();
    }
    expect(await attempts(id)).toBe(1);
  });

  it('sends again to a recipient an operator removed', async () => {
    const id = await claimedRequest();
    const listingId = await listUndeliverableRecipient(
      pool,
      ADDRESS,
      secrets,
      NOW,
    );
    await pool.query(
      `UPDATE undeliverable_recipients
       SET removed_at = $2, removed_reason = 'mailbox restored',
           removed_request_id = 'req_test', removed_actor_source = 'self_declared_operator'
       WHERE id = $1`,
      [listingId, NOW],
    );

    await expect(reserve(id, ADDRESS)).resolves.toEqual({
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      reservationGeneration: 1,
    });
  });

  it('refuses to reserve when the keyring is unavailable', async () => {
    const id = await claimedRequest();
    const keyless = new PostgresEmailDispatchStore(
      client,
      new PostgresEmailDeliveryRequestRepository(undefined),
    );

    await expect(
      keyless.reserveAttempt({
        id,
        attemptedAt: NOW,
        owner: OWNER,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        recipient: ADDRESS,
      }),
    ).rejects.toThrow('authentication address counter keyring is unavailable');
    expect(await attempts(id)).toBe(0);
  });
});
