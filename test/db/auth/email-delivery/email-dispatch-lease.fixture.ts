import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailDeliveryRequestRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import { createPostgresAuthClient } from '../postgres-auth.client';

export const NOW = new Date('2026-12-07T12:00:00.000Z');
export const ADDRESS = 'lease-proof@example.com';
export const OWNER_A = 'lease-proof-a';
export const OWNER_B = 'lease-proof-b';
export const secrets =
  createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
export const cipher = createEmailPayloadCipher(secrets);

export function leaseDatabase(): {
  pool: Pool;
  client: ReturnType<typeof createPostgresAuthClient>;
  store: PostgresEmailDispatchStore;
  reset: () => Promise<void>;
  close: () => Promise<void>;
} {
  const pool = createTestPool();
  const client = createPostgresAuthClient(testDatabaseUrl());
  return {
    pool,
    client,
    store: new PostgresEmailDispatchStore(
      client,
      new PostgresEmailDeliveryRequestRepository(secrets),
    ),
    reset: async () => resetIdentityTables(pool),
    close: async () => {
      await client.close();
      await pool.end();
    },
  };
}

export async function seedLeaseRequest(pool: Pool): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'verification_email';
  const payload = JSON.stringify({
    email: ADDRESS,
    token: 'lease-proof-token',
    expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
  });
  await pool.query(
    `INSERT INTO email_delivery_requests
       (id, kind, status, payload_ciphertext, created_at)
     VALUES ($1, $2, 'queued', $3, $4)`,
    [id, kind, cipher.encrypt(payload, { id, kind }), NOW],
  );
  return id;
}
