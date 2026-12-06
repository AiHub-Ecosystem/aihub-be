import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import type { ResendWebhookEventInput } from '@/modules/auth/email-deliverability/application/resend-webhook-receiver.port';
import { PostgresResendWebhookReceiver } from '@/modules/auth/email-deliverability/infrastructure/postgres-resend-webhook-receiver';
import { PostgresUndeliverableRecipientRepository } from '@/modules/auth/email-deliverability/infrastructure/postgres-undeliverable-recipient-operations';
import { PostgresEmailDispatchStore } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres-email-dispatch-store';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailDeliveryRequestRepository } from '@/modules/auth/email-delivery/infrastructure/postgres-email-delivery-request.repository';
import {
  UNDELIVERABLE_RECIPIENT_PURPOSE,
  fingerprintAddresses,
  undeliverableRecipientLockKey,
} from '@/modules/auth/shared/infrastructure/address-window-counter';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from './postgres-auth.client';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const OWNER = 'outbox-instance-a';
const keys = {
  v1: Buffer.alloc(32, 1).toString('base64'),
  v2: Buffer.alloc(32, 2).toString('base64'),
};
const v1Current: EmailOutboxRuntimeSecrets = { currentKeyId: 'v1', keys };
const v2Current: EmailOutboxRuntimeSecrets = { currentKeyId: 'v2', keys };
const v2Only: EmailOutboxRuntimeSecrets = {
  currentKeyId: 'v2',
  keys: { v2: keys.v2 },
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
        owner: OWNER,
        recipient: 'old@example.com',
      }),
    ).resolves.toBe('recipient_undeliverable');
    expect(await attempts(requestId)).toBe(0);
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
  });

  it('holds when a listing is written under an unknown version after the instance has been running', async () => {
    const requestId = await claimedRequest(v2Only);
    await receiver(v1Current).receive(event('svix-late', 'late@example.com'));
    await expect(
      storeFor(v2Only).reserveAttempt({
        id: requestId,
        attemptedAt: NOW,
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
        owner: OWNER,
        recipient: 'alpha@example.com',
      }),
    ).resolves.toBe('recipient_undeliverable');
  });

  it('is safe beside a concurrent webhook, a removal, a second run, and an interruption', async () => {
    await receiver(v1Current).receive(event('svix-1', 'one@example.com'));
    await receiver(v1Current).receive(event('svix-2', 'two@example.com'));
    await receiver(v1Current).receive(event('svix-3', 'three@example.com'));
    const repository = new PostgresUndeliverableRecipientRepository(
      client,
      v2Current,
    );
    const run = () => runRekey(repository, 1);
    const live = receiver(v2Current).receive(
      event('svix-live', 'two@example.com'),
    );
    const [first, second] = await Promise.all([run(), run()]);
    await live;
    expect([first.kind, second.kind]).toEqual(['completed', 'completed']);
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

    await receiver(v1Current).receive(event('svix-4', 'four@example.com'));
    const four = (await listings()).find(
      (r) => r.removed_at === null && r.key_version === 'v1',
    );
    expect(four).toBeDefined();
    await pool.query(
      `UPDATE undeliverable_recipients SET removed_at = $2, removed_reason = 'restored', removed_request_id = 'req_test', removed_actor_source = 'self_declared_operator' WHERE id = $1`,
      [must(four, 'four').id, NOW],
    );
    const firstPass = await run();
    expect(firstPass.kind).toBe('completed');
    const afterRemoval = await listings();
    const removedRow = afterRemoval.find((r) => r.id === must(four, 'four').id);
    expect(removedRow?.key_version).toBe('v1');
    expect(removedRow?.removed_at).toBeInstanceOf(Date);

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
      const sorted = [...fingerprints].sort((a, b) =>
        `${a.keyVersion}:${a.addressHmac}`.localeCompare(
          `${b.keyVersion}:${b.addressHmac}`,
        ),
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
    expect(() => keyless.hasUnavailableUndeliverableListing()).toThrow(
      'email outbox keyring is unavailable for the held-listing check',
    );
  });
});
