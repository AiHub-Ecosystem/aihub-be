import type { Pool } from 'pg';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import type { ResendWebhookEventInput } from '@/modules/auth/email-deliverability/application/resend-webhook-receiver.port';
import {
  PostgresResendWebhookEventPurger,
  PostgresResendWebhookReceiver,
  pruneClosedUndeliverableRecipients,
  pruneResendWebhookEvents,
} from '@/modules/auth/email-deliverability/infrastructure/postgres-resend-webhook-receiver';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';

const NOW = new Date('2026-12-04T12:00:00Z');
const keys = {
  v1: Buffer.alloc(32, 1).toString('base64'),
  v2: Buffer.alloc(32, 2).toString('base64'),
};
const secrets = { currentKeyId: 'v1', keys };
let pool: Pool;
let client: PostgresAuthClient;
let receiver: PostgresResendWebhookReceiver;

function subject(keyring: EmailOutboxRuntimeSecrets | undefined = secrets) {
  return new PostgresResendWebhookReceiver(
    client,
    keyring,
    prefixedIdGenerator('urc_'),
  );
}

function event(
  svixId: string,
  overrides: Partial<ResendWebhookEventInput> = {},
): ResendWebhookEventInput {
  return {
    svixId,
    eventType: 'email.bounced',
    bounceType: 'Permanent',
    emailId: 'provider-1',
    recipient: 'test@example.com',
    occurredAt: NOW,
    receivedAt: NOW,
    ...overrides,
  };
}

interface Listing {
  id: string;
  reason: string;
  event_count: string;
  key_version: string;
  address_ciphertext: string;
  first_event_at: Date;
  last_event_at: Date;
  removed_at: Date | null;
}

async function listings() {
  return (
    await pool.query<Listing>(
      'SELECT * FROM undeliverable_recipients ORDER BY created_at, id',
    )
  ).rows;
}

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  receiver = subject();
});
beforeEach(async () => resetIdentityTables(pool));
afterAll(async () => {
  await client.close();
  await pool.end();
});

describe('verified Resend delivery persistence', () => {
  it.each([
    ['email.bounced', 'hard_bounce'],
    ['email.complained', 'complaint'],
  ])(
    'lists %s with its reason and encrypted address',
    async (eventType, reason) => {
      await receiver.receive(event('one', { eventType }));
      const rows = await listings();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        reason,
        event_count: '1',
        removed_at: null,
      });
      expect(rows[0]?.address_ciphertext).toMatch(/^v1[.]v1[.]/);
      expect(rows[0]?.address_ciphertext).not.toContain('test@example.com');
      const retained = await pool.query<Record<string, unknown>>(
        'SELECT * FROM resend_webhook_events',
      );
      expect(Object.keys(retained.rows[0] ?? {}).sort()).toEqual([
        'bounce_type',
        'email_id',
        'event_type',
        'occurred_at',
        'received_at',
        'svix_id',
      ]);
    },
  );

  it.each(['Transient', 'Undetermined', 'Unknown'])(
    'stores %s bounce evidence without a listing',
    async (bounceType) => {
      await receiver.receive(event('one', { bounceType }));
      expect(await listings()).toEqual([]);
      expect(
        (await pool.query('SELECT svix_id FROM resend_webhook_events')).rows,
      ).toHaveLength(1);
    },
  );

  it.each([
    'email.delivered',
    'email.delivery_delayed',
    'email.failed',
    'future.event',
  ])('keeps an active listing intact after %s', async (eventType) => {
    await receiver.receive(event('one'));
    const before = await listings();
    await receiver.receive(event('two', { eventType }));
    expect(await listings()).toEqual(before);
  });

  it('deduplicates concurrent retries and changed bodies by delivery ID', async () => {
    await Promise.all(
      Array.from({ length: 8 }, () => receiver.receive(event('same'))),
    );
    await receiver.receive(
      event('same', {
        eventType: 'email.complained',
        recipient: 'different@example.com',
      }),
    );
    expect((await listings()).map((row) => row.event_count)).toEqual(['1']);
    expect(
      (await pool.query('SELECT svix_id FROM resend_webhook_events')).rows,
    ).toEqual([{ svix_id: 'same' }]);
  });

  it('counts distinct deliveries for one provider message and preserves event-time ordering', async () => {
    const earlier = new Date(NOW.getTime() - 1000);
    const later = new Date(NOW.getTime() + 1000);
    await receiver.receive(event('one'));
    await receiver.receive(
      event('two', { eventType: 'email.complained', occurredAt: earlier }),
    );
    await receiver.receive(event('three', { occurredAt: later }));
    await receiver.receive(event('four', { occurredAt: earlier }));
    expect((await listings())[0]).toMatchObject({
      reason: 'complaint',
      event_count: '4',
      first_event_at: earlier,
      last_event_at: later,
    });
  });

  it('serializes distinct concurrent events for one address', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        receiver.receive(event('delivery-' + index)),
      ),
    );
    expect((await listings()).map((row) => row.event_count)).toEqual(['8']);
  });

  it('finds an active listing across retained keys during rotation', async () => {
    await receiver.receive(event('old'));
    const originalId = (await listings())[0]?.id;
    const rotated = subject({ currentKeyId: 'v2', keys });
    await rotated.receive(event('new'));
    expect(await listings()).toHaveLength(1);
    expect((await listings())[0]).toMatchObject({
      id: originalId,
      event_count: '2',
      key_version: 'v2',
    });
  });

  it('preserves the removed audit row and creates a fresh current-key listing', async () => {
    await receiver.receive(event('old'));
    await pool.query(
      "UPDATE undeliverable_recipients SET removed_at = $1, removed_reason = 'restored', removed_request_id = 'req_test', removed_actor_source = 'self_declared_operator'",
      [NOW],
    );
    const closed = (await listings())[0];
    await subject({ currentKeyId: 'v2', keys }).receive(event('new'));
    const rows = await listings();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.removed_at !== null)).toEqual(closed);
    expect(rows.find((row) => row.removed_at === null)).toMatchObject({
      key_version: 'v2',
      event_count: '1',
    });
  });

  it('rolls back the event after encryption failure and accepts a retry', async () => {
    const broken = subject({ currentKeyId: 'v1', keys: { v1: 'invalid' } });
    await expect(broken.receive(event('retry'))).rejects.toMatchObject({
      httpStatus: 503,
    });
    expect(
      (await pool.query('SELECT * FROM resend_webhook_events')).rows,
    ).toEqual([]);
    expect(await listings()).toEqual([]);
    await receiver.receive(event('retry'));
    expect(await listings()).toHaveLength(1);
    await new PostgresResendWebhookReceiver(
      client,
      undefined,
      prefixedIdGenerator('urc_'),
    ).receive(event('retry'));
    expect((await listings())[0]?.event_count).toBe('1');
  });

  it('rejects a missing keyring without committing the event', async () => {
    const missing = new PostgresResendWebhookReceiver(
      client,
      undefined,
      prefixedIdGenerator('urc_'),
    );
    await expect(missing.receive(event('missing'))).rejects.toMatchObject({
      httpStatus: 503,
    });
    expect(
      (await pool.query('SELECT * FROM resend_webhook_events')).rows,
    ).toEqual([]);
  });

  it('correlates an early event at read time and prunes by receive-time retention', async () => {
    const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86400000);
    await receiver.receive(
      event('unmatched-expired', {
        eventType: 'future.event',
        emailId: 'missing',
        receivedAt: daysAgo(7),
      }),
    );
    await receiver.receive(
      event('unmatched-live', {
        eventType: 'future.event',
        emailId: 'missing',
        receivedAt: daysAgo(6),
      }),
    );
    await receiver.receive(
      event('joined-live', {
        eventType: 'email.delivered',
        receivedAt: daysAgo(29),
        occurredAt: daysAgo(40),
      }),
    );
    await receiver.receive(
      event('joined-expired', {
        eventType: 'email.delivered',
        receivedAt: daysAgo(30),
      }),
    );
    expect(
      (
        await pool.query(
          'SELECT event.svix_id FROM resend_webhook_events event JOIN email_delivery_requests request ON request.provider_message_id = event.email_id',
        )
      ).rows,
    ).toEqual([]);
    await pool.query(
      "INSERT INTO email_delivery_requests (id,kind,status,attempts,created_at,completed_at,last_attempt_at,provider_message_id) VALUES ($2,'api_key_near_expiry_notification','provider_accepted',1,$1,$1,$1,'provider-1')",
      [NOW, prefixedIdGenerator('edr_')(NOW)],
    );
    const joined = await pool.query<{ svix_id: string }>(
      'SELECT event.svix_id FROM resend_webhook_events event JOIN email_delivery_requests request ON request.provider_message_id = event.email_id ORDER BY event.svix_id',
    );
    expect(joined.rows.map((row) => row.svix_id)).toEqual([
      'joined-expired',
      'joined-live',
    ]);
    expect(await new PostgresResendWebhookEventPurger(client).prune(NOW)).toBe(
      2,
    );
    expect(
      (
        await pool.query<{ svix_id: string }>(
          'SELECT svix_id FROM resend_webhook_events ORDER BY svix_id',
        )
      ).rows.map((row) => row.svix_id),
    ).toEqual(['joined-live', 'unmatched-live']);
  });

  it('prunes in bounded batches and preserves rows that become correlated', async () => {
    const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86400000);
    for (let index = 0; index < 3; index += 1) {
      await receiver.receive(
        event(`batch-${index}`, {
          eventType: 'future.event',
          emailId: 'missing',
          receivedAt: daysAgo(8),
        }),
      );
    }
    await receiver.receive(
      event('late-correlation', {
        eventType: 'email.delivered',
        receivedAt: daysAgo(8),
      }),
    );
    await pool.query(
      "INSERT INTO email_delivery_requests (id,kind,status,attempts,created_at,completed_at,last_attempt_at,provider_message_id) VALUES ($2,'api_key_near_expiry_notification','provider_accepted',1,$1,$1,$1,'provider-1')",
      [NOW, prefixedIdGenerator('edr_')(NOW)],
    );

    expect(await pruneResendWebhookEvents(client, NOW, 2)).toBe(2);
    expect(await pruneResendWebhookEvents(client, NOW, 2)).toBe(1);
    expect(await pruneResendWebhookEvents(client, NOW, 2)).toBe(0);
    expect(
      (
        await pool.query<{ svix_id: string }>(
          'SELECT svix_id FROM resend_webhook_events',
        )
      ).rows.map(({ svix_id }) => svix_id),
    ).toEqual(['late-correlation']);
  });

  it('purges only closed listings after one year and keeps active rows', async () => {
    await receiver.receive(
      event('active', { recipient: 'active@example.com' }),
    );
    await receiver.receive(
      event('closed', { recipient: 'closed@example.com' }),
    );
    await pool.query(
      `UPDATE undeliverable_recipients
       SET removed_at = $1, removed_reason = 'operator review',
           removed_request_id = 'req_purge', removed_actor_source = 'self_declared_operator'
       WHERE id = (SELECT id FROM undeliverable_recipients ORDER BY id DESC LIMIT 1)`,
      [new Date(NOW.getTime() - 366 * 86400000)],
    );
    expect(await pruneClosedUndeliverableRecipients(client, NOW)).toBe(1);
    expect(
      (await listings()).filter((row) => row.removed_at === null),
    ).toHaveLength(1);
    expect(
      (await listings()).filter((row) => row.removed_at !== null),
    ).toHaveLength(0);
  });
});
