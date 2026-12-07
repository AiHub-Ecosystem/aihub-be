import { randomBytes } from 'node:crypto';

import type { Pool } from 'pg';

import { createTestPool, resetIdentityTables } from '../../shared/database';

const ORGANIZATION_ID = 'org_replay_check';
const INVITATION_OPERATION = 'organizations.invitations.create';

let pool: Pool;

beforeAll(() => {
  pool = createTestPool();
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query(
    'DELETE FROM idempotency_records WHERE organization_id = $1',
    [ORGANIZATION_ID],
  );
  await pool.query(
    "INSERT INTO organizations (id, name, status) VALUES ($1, 'Replay', 'active')",
    [ORGANIZATION_ID],
  );
});

/**
 * The completion any release makes: a replay snapshot stored for one key. A
 * release before #2217 stored the recipient email in an invitation snapshot.
 */
function complete(operation: string, responseBody: unknown): Promise<unknown> {
  return pool.query(
    `INSERT INTO idempotency_records (
       organization_id, operation, idempotency_key, request_fingerprint, state,
       request_id, response_status, response_body, completed_at, expires_at,
       actor_scope
     ) VALUES (
       $1, $2, $3, $4, 'completed', 'req_probe', 201, $5::jsonb, now(),
       now() + interval '1 day', 'usr_inviter'
     )`,
    [
      ORGANIZATION_ID,
      operation,
      `key-${randomBytes(6).toString('hex')}`,
      randomBytes(32),
      JSON.stringify(responseBody),
    ],
  );
}

const snapshot = {
  invitationId: 'oiv_01M8ZANNP7128TRXBGFPPHBBT1',
  organizationId: ORGANIZATION_ID,
  role: 'member',
  expiresAt: '2026-12-05T01:28:33.223Z',
  emailDeliveryStatus: 'queued',
};

describe('the invitation replay email check constraint (#2217)', () => {
  it('refuses an invitation snapshot that carries the recipient email', async () => {
    await expect(
      complete(INVITATION_OPERATION, {
        ...snapshot,
        email: 'invitee@example.com',
      }),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'idempotency_records_invitation_replay_email_check',
    });
  });

  it('accepts the snapshot the current release writes', async () => {
    await expect(
      complete(INVITATION_OPERATION, snapshot),
    ).resolves.toBeDefined();
  });

  it('leaves the snapshots of other operations alone', async () => {
    await expect(
      complete('organizations.create', { email: 'owner@example.com' }),
    ).resolves.toBeDefined();
  });
});
