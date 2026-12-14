import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { EMAIL_DELIVERY_KINDS } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import { readEmailRefundUnresolvedAge } from '@/modules/auth/email-delivery/infrastructure/outbox-store/refund-outcomes/postgres-email-refund-outcomes';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../../shared/database';
import { createPostgresAuthClient } from '../../postgres-auth.client';

let pool: Pool;
let authClient: ReturnType<typeof createPostgresAuthClient>;

beforeAll(() => {
  pool = createTestPool();
  authClient = createPostgresAuthClient(testDatabaseUrl());
});

afterAll(async () => {
  await pool.end();
  await authClient.close();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
});

describe('email refund unresolved age query', () => {
  it('reports oldest pending refund evidence, folds unknown kinds, and excludes committed refunds', async () => {
    const now = new Date('2026-12-08T12:00:00.000Z');
    const rows = [
      { kind: 'verification_email', attemptAgeSeconds: 600 },
      { kind: 'verification_email', attemptAgeSeconds: 120 },
      { kind: 'password_reset_email', attemptAgeSeconds: 900 },
      {
        kind: 'verification_email',
        attemptAgeSeconds: 1_200,
        committed: true,
      },
    ];

    for (const row of rows) {
      const createdAt = new Date(now.getTime() - 3_600_000);
      const lastAttemptAt = new Date(
        now.getTime() - row.attemptAgeSeconds * 1_000,
      );
      await pool.query(
        `INSERT INTO email_delivery_requests
          (id, kind, status, payload_ciphertext, created_at, last_attempt_at, refund_intent, refund_committed_at)
         VALUES ($1, $2, 'queued', 'fixture-ciphertext', $3, $4, '{}'::jsonb, $5)`,
        [
          'edr_' + ulid(),
          row.kind,
          createdAt,
          lastAttemptAt,
          row.committed === true ? now : null,
        ],
      );
    }

    const samples = await readEmailRefundUnresolvedAge(authClient, {
      now,
      kinds: EMAIL_DELIVERY_KINDS.filter(
        (kind) => kind !== 'password_reset_email',
      ),
    });

    expect(samples).toEqual(
      expect.arrayContaining([
        { kind: 'verification_email', oldestAgeSeconds: 600 },
        { kind: 'unknown', oldestAgeSeconds: 900 },
      ]),
    );
    expect(samples).toHaveLength(2);
  });
});
