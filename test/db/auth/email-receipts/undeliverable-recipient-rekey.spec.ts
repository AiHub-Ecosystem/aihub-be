import type { Pool, PoolClient } from 'pg';
import { ulid } from 'ulid';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import type { ResendWebhookEventInput } from '@/modules/auth/email-deliverability/application/resend-webhook-receiver.port';
import { PostgresResendWebhookReceiver } from '@/modules/auth/email-deliverability/infrastructure/postgres-resend-webhook-receiver';
import { PostgresUndeliverableRecipientRepository } from '@/modules/auth/email-deliverability/infrastructure/postgres-undeliverable-recipient-operations';
import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-dispatch-store';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailDeliveryRequestRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import {
  UNDELIVERABLE_RECIPIENT_PURPOSE,
  assertRetainedKeyVersionsCoverLiveWindows,
  compareUndeliverableRecipientFingerprints,
  fingerprintAddresses,
  undeliverableRecipientLockKey,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const OWNER = 'outbox-instance-a';
const keys = {
  v1: Buffer.alloc(32, 1).toString('base64'),
  v2: Buffer.alloc(32, 2).toString('base64'),
};
const v3Key = Buffer.alloc(32, 3).toString('base64');
const v1Current: EmailOutboxRuntimeSecrets = { currentKeyId: 'v1', keys };
const v2Current: EmailOutboxRuntimeSecrets = { currentKeyId: 'v2', keys };
const v2Only: EmailOutboxRuntimeSecrets = {
  currentKeyId: 'v2',
  keys: { v2: keys.v2 },
};
const v3Current: EmailOutboxRuntimeSecrets = {
  currentKeyId: 'v3',
  keys: { ...keys, v3: v3Key },
};

let pool: Pool;
let client: PostgresAuthClient;

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
});

function receiver(
  secrets: EmailOutboxRuntimeSecrets,
): PostgresResendWebhookReceiver {
  return new PostgresResendWebhookReceiver(
    client,
    secrets,
    prefixedIdGenerator('urc_'),
  );
}

function event(
  svixId: string,
  recipient: string,
  overrides: Partial<ResendWebhookEventInput> = {},
): ResendWebhookEventInput {
  return {
    svixId,
    eventType: 'email.bounced',
    bounceType: 'Permanent',
    emailId: 'provider-1',
    recipient,
    occurredAt: NOW,
    receivedAt: NOW,
    ...overrides,
  };
}

interface ListingRow {
  id: string;
  key_version: string;
  address_ciphertext: string;
  reason: string;
  event_count: string;
  first_event_at: Date;
  last_event_at: Date;
  removed_at: Date | null;
}

async function listings(): Promise<ListingRow[]> {
  return (
    await pool.query<ListingRow>(
      'SELECT id, key_version, address_ciphertext, reason, event_count, first_event_at, last_event_at, removed_at FROM undeliverable_recipients ORDER BY created_at, id',
    )
  ).rows;
}

async function claimedRequest(
  secrets: EmailOutboxRuntimeSecrets,
): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'api_key_near_expiry_notification';
  const cipher = createEmailPayloadCipher(secrets);
  await pool.query(
    `INSERT INTO email_delivery_requests (id, kind, status, payload_ciphertext, attempts, created_at)
     VALUES ($1, $2, 'queued', $3, 0, $4)`,
    [id, kind, cipher.encrypt('{}', { id, kind }), NOW],
  );
  const store = new PostgresEmailDispatchStore(
    client,
    new PostgresEmailDeliveryRequestRepository(secrets),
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

async function attempts(id: string): Promise<number> {
  const result = await pool.query<{ attempts: number }>(
    'SELECT attempts FROM email_delivery_requests WHERE id = $1',
    [id],
  );
  return result.rows[0]?.attempts ?? -1;
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(label + ' is missing');
  return value;
}

function storeFor(
  secrets: EmailOutboxRuntimeSecrets,
): PostgresEmailDispatchStore {
  return new PostgresEmailDispatchStore(
    client,
    new PostgresEmailDeliveryRequestRepository(secrets),
  );
}

async function runRekey(
  repository: PostgresUndeliverableRecipientRepository,
  batchSize?: number,
) {
  const { rekeyUndeliverableRecipients } = await import(
    '@/modules/auth/email-deliverability/application/undeliverable-recipient-rekey'
  );
  return rekeyUndeliverableRecipients({
    repository,
    currentKeyId: 'v2',
    toKey: 'v2',
    decrypt: (c) => repository.decrypt(c),
    fingerprint: (a) => repository.fingerprintFor('v2', a),
    seal: (a) => repository.seal(a),
    ...(batchSize === undefined ? {} : { batchSize }),
  });
}

const ADVISORY_LOCK_SQL =
  'WITH lock AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) SELECT 1 AS locked FROM lock';

/**
 * Runs one re-key pass while a separate transaction holds the advisory locks
 * the pass takes for `address`'s v1 and v2 fingerprints, then calls `between`
 * before the pass resumes. That puts `between` exactly between the pass's read
 * of a row and its guarded write, where the ordering under test lives.
 */
async function rekeyBesideLockHolder(
  repository: PostgresUndeliverableRecipientRepository,
  address: string,
  between: (holder: PoolClient) => Promise<void>,
) {
  const locks = [
    ...fingerprintAddresses(
      address,
      v2Current,
      UNDELIVERABLE_RECIPIENT_PURPOSE,
    ),
  ].sort(compareUndeliverableRecipientFingerprints);
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    const holderPid = (
      await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    ).rows[0]?.pid;
    for (const fingerprint of locks) {
      await holder.query(ADVISORY_LOCK_SQL, [
        undeliverableRecipientLockKey(fingerprint),
      ]);
    }
    const rekeyPromise = runRekey(repository, 1);
    expect(
      await waitForBlockedBy(pool, must(holderPid, 'holderPid')),
    ).toBeGreaterThan(0);
    await between(holder);
    await holder.query('COMMIT');
    return await rekeyPromise;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
}

describe('Undeliverable Recipient protection across key retirement (#2307)', () => {
  it('holds every dispatch with no attempt spent while an active listing uses a missing key version, even with empty counter tables', async () => {
    await receiver(v1Current).receive(event('svix-1', 'old@example.com'));
    await receiver(v1Current).receive(
      event('svix-closed', 'closed@example.com'),
    );
    const byAddress = new PostgresUndeliverableRecipientRepository(
      client,
      v1Current,
    );
    const all = await listings();
    const closedRow = all.find(
      (r) => byAddress.decrypt(r.address_ciphertext) === 'closed@example.com',
    );
    expect(closedRow).toBeDefined();
    await pool.query(
      `UPDATE undeliverable_recipients SET removed_at = $2, removed_reason = 'restored', removed_request_id = 'req_test', removed_actor_source = 'self_declared_operator' WHERE id = $1`,
      [must(closedRow, 'closedRow').id, NOW],
    );
    expect(
      await pool.query(
        'SELECT count(*)::int AS n FROM auth_email_recipient_rate_limits',
      ),
    ).toMatchObject({ rows: [{ n: 0 }] });
    expect(
      await pool.query(
        'SELECT count(*)::int AS n FROM auth_registration_attempt_counters',
      ),
    ).toMatchObject({ rows: [{ n: 0 }] });

    const requestId = await claimedRequest(v2Only);
    const v2Store = storeFor(v2Only);
    await expect(
      v2Store.reserveAttempt({
        id: requestId,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        owner: OWNER,
        recipient: 'other@example.com',
      }),
    ).resolves.toBe('held_unavailable_listing');
    expect(await attempts(requestId)).toBe(0);
    const status = await pool.query<{ status: string }>(
      'SELECT status FROM email_delivery_requests WHERE id = $1',
      [requestId],
    );
    expect(status.rows[0]?.status).toBe('queued');

    const v1Store = storeFor(v1Current);
    await expect(
      v1Store.reserveAttempt({
        id: requestId,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        owner: OWNER,
        recipient: 'old@example.com',
      }),
    ).resolves.toBe('recipient_undeliverable');
    expect(await attempts(requestId)).toBe(0);
  });

  it('holds dispatch for a missing key version when counter windows under it have expired', async () => {
    await receiver(v1Current).receive(
      event('svix-expired', 'expired@example.com'),
    );
    const expiredAt = new Date(NOW.getTime() - 60 * 60 * 1000);
    const expiredWindowStart = new Date(
      expiredAt.getTime() - 24 * 60 * 60 * 1000,
    );
    await pool.query(
      `INSERT INTO auth_email_recipient_rate_limits (key_version, address_hmac, window_started_at, expires_at, request_count)
       VALUES ('v1', $1, $2, $3, 1)`,
      ['c'.repeat(64), expiredWindowStart, expiredAt],
    );
    await pool.query(
      `INSERT INTO auth_registration_attempt_counters (key_version, address_hmac, window_started_at, expires_at, attempt_count)
       VALUES ('v1', $1, $2, $3, 2)`,
      ['d'.repeat(64), expiredWindowStart, expiredAt],
    );
    // Expired windows let the boot gate pass with v1 already dropped, which is
    // the state where a stale listing could be mistaken for a harmless one.
    await expect(
      assertRetainedKeyVersionsCoverLiveWindows(client, v2Only, NOW),
    ).resolves.toBeUndefined();

    const requestId = await claimedRequest(v2Only);
    await expect(
      storeFor(v2Only).reserveAttempt({
        id: requestId,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        owner: OWNER,
        recipient: 'expired@example.com',
      }),
    ).resolves.toBe('held_unavailable_listing');
    expect(await attempts(requestId)).toBe(0);
    const status = await pool.query<{ status: string }>(
      'SELECT status FROM email_delivery_requests WHERE id = $1',
      [requestId],
    );
    expect(status.rows[0]?.status).toBe('queued');
  });

  it('keeps a deduplicated replay under the old key and migrates only a fresh event control', async () => {
    await receiver(v1Current).receive(
      event('svix-replay', 'first@example.com'),
    );
    await receiver(v2Current).receive(
      event('svix-replay', 'first@example.com'),
    );
    await receiver(v2Current).receive(
      event('svix-fresh', 'second@example.com'),
    );
    const rows = await listings();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.key_version === 'v1')).toMatchObject({
      event_count: '1',
    });
    expect(rows.find((r) => r.key_version === 'v2')).toMatchObject({
      event_count: '1',
    });
    const first = rows.find((r) => r.key_version === 'v1');
    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Only,
    );
    expect(() =>
      repository.decrypt(must(first, 'first').address_ciphertext),
    ).toThrow('Undeliverable Recipient address is unavailable');
    const second = rows.find((r) => r.key_version === 'v2');
    expect(repository.decrypt(must(second, 'second').address_ciphertext)).toBe(
      'second@example.com',
    );

    // The rest of the issue's last criterion: the replay row is still in
    // force for dispatch, not merely unreadable. While the v1 key is missing
    // every dispatch is held, including one to an unrelated address; the fresh
    // control under the retained key stays blocked; restoring v1 makes the
    // original address block again.
    const requestId = await claimedRequest(v2Only);
    const v2OnlyStore = storeFor(v2Only);
    const reserve = (recipient: string, secrets = v2Only) =>
      storeFor(secrets).reserveAttempt({
        id: requestId,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        owner: OWNER,
        recipient,
      });
    await expect(reserve('other@example.com')).resolves.toBe(
      'held_unavailable_listing',
    );
    expect(await attempts(requestId)).toBe(0);
    const status = await pool.query<{ status: string }>(
      'SELECT status FROM email_delivery_requests WHERE id = $1',
      [requestId],
    );
    expect(status.rows[0]?.status).toBe('queued');

    await expect(
      v2OnlyStore.reserveAttempt({
        id: requestId,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        owner: OWNER,
        recipient: 'second@example.com',
      }),
    ).resolves.toBe('recipient_undeliverable');
    expect(await attempts(requestId)).toBe(0);
    await expect(reserve('first@example.com', v1Current)).resolves.toBe(
      'recipient_undeliverable',
    );
    expect(await attempts(requestId)).toBe(0);
  });

  it('holds when a listing is written under an unknown version after the instance has been running', async () => {
    const requestId = await claimedRequest(v2Only);
    await receiver(v1Current).receive(event('svix-late', 'late@example.com'));
    await expect(
      storeFor(v2Only).reserveAttempt({
        id: requestId,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        owner: OWNER,
        recipient: 'someone@example.com',
      }),
    ).resolves.toBe('held_unavailable_listing');
    expect(await attempts(requestId)).toBe(0);
  });

  it('rekeys active listings onto the current key, preserves identity fields, and leaves closed rows untouched', async () => {
    await receiver(v1Current).receive(event('svix-a', 'alpha@example.com'));
    await receiver(v1Current).receive(
      event('svix-b', 'beta@example.com', { eventType: 'email.complained' }),
    );
    await receiver(v1Current).receive(event('svix-c', 'gamma@example.com'));
    const byAddress = new PostgresUndeliverableRecipientRepository(
      client,
      v1Current,
    );
    const gamma = (await listings()).find(
      (r) => byAddress.decrypt(r.address_ciphertext) === 'gamma@example.com',
    );
    expect(gamma).toBeDefined();
    await pool.query(
      `UPDATE undeliverable_recipients SET removed_at = $2, removed_reason = 'restored', removed_request_id = 'req_test', removed_actor_source = 'self_declared_operator' WHERE id = $1`,
      [must(gamma, 'gamma').id, NOW],
    );
    const before = await listings();
    const closedBefore = before.find((r) => r.removed_at !== null);
    expect(closedBefore).toBeDefined();

    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Current,
    );
    const outcome = await runRekey(repository, 1);
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('unreachable');
    expect(outcome.summary).toMatchObject({
      rekeyed: 2,
      unreadable: 0,
      remaining: 0,
    });

    const after = await listings();
    const closedAfter = after.find((r) => r.removed_at !== null);
    expect(closedAfter).toEqual(closedBefore);
    const moved = after
      .filter((r) => r.removed_at === null)
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(moved.map((r) => r.key_version)).toEqual(['v2', 'v2']);
    for (const row of moved) {
      const original = before.find((r) => r.id === row.id);
      expect(row).toMatchObject({
        reason: original?.reason,
        event_count: original?.event_count,
        first_event_at: original?.first_event_at,
        last_event_at: original?.last_event_at,
      });
    }
    const readable = new PostgresUndeliverableRecipientRepository(
      client,
      v2Only,
    );
    expect(
      moved.map((r) => readable.decrypt(r.address_ciphertext)).sort(),
    ).toEqual(['alpha@example.com', 'beta@example.com']);

    const held = await claimedRequest(v2Only);
    await expect(
      storeFor(v2Only).reserveAttempt({
        id: held,
        attemptedAt: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        owner: OWNER,
        recipient: 'alpha@example.com',
      }),
    ).resolves.toBe('recipient_undeliverable');
  });

  it('keeps a listing removed when the removal commits between the rekey read and its guarded write', async () => {
    await receiver(v1Current).receive(event('svix-race', 'race@example.com'));
    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Current,
    );
    const row = must((await listings())[0], 'row');
    const address = repository.decrypt(row.address_ciphertext);
    // The pass has already read this row: commit the operator removal
    // between that read and the guarded write.
    const outcome = await rekeyBesideLockHolder(
      repository,
      address,
      async (holder) => {
        await holder.query(
          `UPDATE undeliverable_recipients SET removed_at = $2, removed_reason = 'restored', removed_request_id = 'req_test', removed_actor_source = 'self_declared_operator' WHERE id = $1`,
          [row.id, NOW],
        );
      },
    );
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('unreachable');
    expect(outcome.summary).toMatchObject({
      rekeyed: 0,
      changed: 1,
      remaining: 0,
    });
    const after = must(
      (await listings()).find((r) => r.id === row.id),
      'after',
    );
    expect(after.key_version).toBe('v1');
    expect(after.removed_at).toBeInstanceOf(Date);
  });

  it('never moves a listing backwards onto a retired key version', async () => {
    await receiver(v1Current).receive(
      event('svix-forward', 'forward@example.com'),
    );
    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Current,
    );
    const row = must((await listings())[0], 'row');
    const address = repository.decrypt(row.address_ciphertext);
    const advanced = new PostgresUndeliverableRecipientRepository(
      client,
      v3Current,
    );
    // A newer writer advances the row to v3 while this pass still holds the
    // v1 read, so the pass must not overwrite it with the older v2 target.
    const outcome = await rekeyBesideLockHolder(
      repository,
      address,
      async (holder) => {
        await holder.query(
          `UPDATE undeliverable_recipients SET key_version = 'v3', address_hmac = $2, address_ciphertext = $3 WHERE id = $1`,
          [
            row.id,
            advanced.fingerprintFor('v3', address),
            advanced.seal(address),
          ],
        );
      },
    );
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('unreachable');
    expect(outcome.summary).toMatchObject({
      rekeyed: 0,
      changed: 1,
      remaining: 1,
    });
    const after = must(
      (await listings()).find((r) => r.id === row.id),
      'after',
    );
    expect(after.key_version).toBe('v3');
  });

  it('is safe beside a second run and an interruption, and resumes', async () => {
    await receiver(v1Current).receive(event('svix-1', 'one@example.com'));
    await receiver(v1Current).receive(event('svix-2', 'two@example.com'));
    await receiver(v1Current).receive(event('svix-3', 'three@example.com'));
    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Current,
    );
    const run = () => runRekey(repository, 1);
    expect((await run()).kind).toBe('completed');
    expect((await run()).kind).toBe('completed');
    await receiver(v2Current).receive(event('svix-live', 'two@example.com'));
    const rows = await listings();
    expect(rows.filter((r) => r.removed_at === null)).toHaveLength(3);
    expect(
      rows.find((r) => r.key_version === 'v2' && r.event_count === '2'),
    ).toBeDefined();
    expect([
      ...new Set(
        rows.filter((r) => r.removed_at === null).map((r) => r.key_version),
      ),
    ]).toEqual(['v2']);

    await receiver(v1Current).receive(event('svix-5', 'five@example.com'));
    await receiver(v1Current).receive(event('svix-6', 'six@example.com'));
    let calls = 0;
    const { rekeyUndeliverableRecipients } = await import(
      '@/modules/auth/email-deliverability/application/undeliverable-recipient-rekey'
    );
    const interrupted = await rekeyUndeliverableRecipients({
      repository: {
        keyReferences: () => repository.keyReferences(),
        listActiveOutsideKey: (input) => repository.listActiveOutsideKey(input),
        countActiveOutsideKey: (keyId) =>
          repository.countActiveOutsideKey(keyId),
        rekeyActive: async (input) => {
          calls += 1;
          if (calls === 2) throw new Error('interrupted');
          return repository.rekeyActive(input);
        },
      },
      currentKeyId: 'v2',
      toKey: 'v2',
      decrypt: (c) => repository.decrypt(c),
      fingerprint: (a) => repository.fingerprintFor('v2', a),
      seal: (a) => repository.seal(a),
      batchSize: 1,
    });
    expect(interrupted.kind).toBe('interrupted');
    if (interrupted.kind !== 'interrupted') throw new Error('unreachable');
    expect(interrupted.summary.rekeyed).toBe(1);
    const resumed = await run();
    expect(resumed.kind).toBe('completed');
    expect(
      (await listings()).filter(
        (r) => r.removed_at === null && r.key_version === 'v1',
      ),
    ).toHaveLength(0);
  });

  it('counts unreadable rows, reports references separately, and refuses a non-current target', async () => {
    await receiver(v1Current).receive(event('svix-ok', 'ok@example.com'));
    await pool.query(
      `INSERT INTO undeliverable_recipients (id, key_version, address_hmac, address_ciphertext, reason, first_event_at, last_event_at, event_count, created_at)
       VALUES ($1, 'v1', $2, 'v1.v1.bad.bad', 'hard_bounce', $3, $3, 1, $3)`,
      [`urc_${ulid()}`, 'a'.repeat(64), NOW],
    );
    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Current,
    );
    expect(await repository.keyReferences()).toEqual([
      { keyVersion: 'v1', active: 2, closed: 0 },
    ]);
    const { rekeyUndeliverableRecipients } = await import(
      '@/modules/auth/email-deliverability/application/undeliverable-recipient-rekey'
    );
    const refused = await rekeyUndeliverableRecipients({
      repository,
      currentKeyId: 'v2',
      toKey: 'v1',
      decrypt: (c) => repository.decrypt(c),
      fingerprint: (a) => repository.fingerprintFor('v1', a),
      seal: (a) => repository.seal(a),
    });
    expect(refused).toEqual({ kind: 'refused', currentKeyId: 'v2' });
    const outcome = await runRekey(repository);
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('unreachable');
    expect(outcome.summary).toMatchObject({
      rekeyed: 1,
      unreadable: 1,
      remaining: 1,
    });
  });

  it('does not deadlock against a webhook that holds the first fingerprint lock', async () => {
    await receiver(v1Current).receive(event('svix-dead', 'dead@example.com'));
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const holderPid = (
        await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0]?.pid;
      const repository = new PostgresUndeliverableRecipientRepository(
        client,
        v2Current,
      );
      const address = repository.decrypt(
        must((await listings())[0], 'listing').address_ciphertext,
      );
      const fingerprints = fingerprintAddresses(
        address,
        v2Current,
        UNDELIVERABLE_RECIPIENT_PURPOSE,
      );
      const sorted = [...fingerprints].sort(
        compareUndeliverableRecipientFingerprints,
      );
      await holder.query(
        'WITH lock AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) SELECT 1 AS locked FROM lock',
        [undeliverableRecipientLockKey(must(sorted[0], 'sorted[0]'))],
      );
      const rekeyPromise = runRekey(repository);
      const blockedPid = await waitForBlockedBy(
        pool,
        must(holderPid, 'holderPid'),
      );
      expect(blockedPid).toBeGreaterThan(0);
      await holder.query(
        'WITH lock AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) SELECT 1 AS locked FROM lock',
        [undeliverableRecipientLockKey(must(sorted[1], 'sorted[1]'))],
      );
      await holder.query('COMMIT');
      const outcome = await rekeyPromise;
      expect(outcome.kind).toBe('completed');
      expect((await listings())[0]?.key_version).toBe('v2');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('reports a duplicate active listing under the target key by ID without merging', async () => {
    await receiver(v1Current).receive(event('svix-old', 'dup@example.com'));
    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Current,
    );
    const oldRow = must((await listings())[0], 'oldRow');
    const targetHmac = repository.fingerprintFor('v2', 'dup@example.com');
    const dupId = 'urc_' + ulid();
    await pool.query(
      `INSERT INTO undeliverable_recipients (id, key_version, address_hmac, address_ciphertext, reason, first_event_at, last_event_at, event_count, created_at) VALUES ($1, 'v2', $2, $3, 'hard_bounce', $4, $4, 1, $4)`,
      [dupId, targetHmac, oldRow.address_ciphertext, NOW],
    );
    const outcome = await runRekey(repository);
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') throw new Error('unreachable');
    expect(outcome.summary.duplicateActive).toBe(1);
    expect(outcome.summary.duplicateActiveIds).toEqual([oldRow.id]);
    expect(
      (await listings()).filter((r) => r.removed_at === null),
    ).toHaveLength(2);
  });

  it('reads not-held for an active listing under a loaded key through the scheduler store wiring', async () => {
    await receiver(v2Current).receive(
      event('svix-loaded', 'loaded@example.com'),
    );
    const schedulerStore = PostgresEmailDispatchStore.withKeyring(
      client,
      v2Current,
    );
    expect(await schedulerStore.hasUnavailableUndeliverableListing()).toBe(
      false,
    );
    const keyless = new PostgresEmailDispatchStore(client);
    await expect(keyless.hasUnavailableUndeliverableListing()).rejects.toThrow(
      'email outbox keyring is unavailable for the held-listing check',
    );
  });
});
