import { createHash, randomBytes } from 'node:crypto';

import { ulid } from 'ulid';

import { EmailDeliveryPoller } from '@/modules/auth/email-delivery/application/poller/email-delivery-poller';
import type {
  EmailNoticeResolvers,
  EmailPayloadCipherPort,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type {
  EmailDispatchOptions,
  EmailMessage,
  EmailProviderResponse,
  EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { setEmailOutboxCancellationSource } from '@/modules/auth/email-delivery/infrastructure/metrics/email-delivery-metrics';
import { readEmailOutboxCancellationTimestamps } from '@/modules/auth/email-delivery/infrastructure/outbox-store/postgres/postgres-email-outbox-cancellation-metrics';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailCredentialRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-credential.repository';
import { createOperatorEmailRestoreRecovery } from '@/modules/auth/public/email-outbox';
import { findInvitationCredential } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import { sample } from '../../../support/metrics/metric-sample';

import { cipher, leaseDatabase, secrets } from './email-dispatch-lease.fixture';
import {
  allowInvitationEmailRateLimit,
  allowProviderOutagePermit,
  allowSendRateReservation,
} from './email-dispatch-permits';

const RESTORE_POINT = new Date('2026-10-05T12:00:00.000Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** The fence is placed half an hour after the dump, so restored rows predate it. */
const FENCE_TIME = new Date(RESTORE_POINT.getTime() + 30 * MINUTE);
const RESTORED_AT = new Date(RESTORE_POINT.getTime() - 30 * MINUTE);

/** Resend keeps idempotency keys for 24 hours (ADR-0122). */
const PROVIDER_IDEMPOTENCY_RETENTION_MS = 24 * HOUR;

const foreignSecrets: EmailOutboxRuntimeSecrets = {
  currentKeyId: 'unseen-2026-11',
  keys: { 'unseen-2026-11': randomBytes(32).toString('base64') },
};
const foreignCipher = createEmailPayloadCipher(foreignSecrets);

const { pool, client, store, reset, close } = leaseDatabase();
const recovery = createOperatorEmailRestoreRecovery(client);
const retainedKeyVersions = Object.keys(secrets.keys);

let clockMs = RESTORE_POINT.getTime();
const now = (): Date => new Date(clockMs);
const advanceTo = (offsetMs: number): void => {
  clockMs = RESTORE_POINT.getTime() + offsetMs;
};

const nearExpiryRecipients = new Map<string, string>();

function noticeResolvers(): EmailNoticeResolvers {
  return {
    apiKeyNearExpiry: {
      resolve: async (payload) => {
        const email = nearExpiryRecipients.get(payload.userAccountId);
        if (email === undefined) return undefined;
        return {
          email,
          organizationId: payload.organizationId,
          organizationName: 'Resonance',
          apiKeys: payload.apiKeyIds.map((id) => ({
            id,
            name: 'Batch grader',
            expiresAt: new Date(RESTORE_POINT.getTime() + 24 * HOUR),
          })),
        };
      },
    },
  };
}

beforeEach(async () => {
  await reset();
  clockMs = RESTORE_POINT.getTime();
  nearExpiryRecipients.clear();
});
afterAll(close);

function sha256(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * Simulated Resend: an accepted send is remembered under its idempotency key
 * for 24 hours, so a retry inside that window is suppressed, and a retry after
 * it is delivered again.
 */
class SimulatedResend implements EmailSenderPort {
  readonly delivered: { readonly recipient: string; readonly key: string }[] =
    [];
  readonly suppressedKeys: string[] = [];
  readonly attemptedKeys: string[] = [];
  private readonly acceptedAt = new Map<string, number>();

  constructor(private readonly clock: () => Date) {}

  async send(
    message: EmailMessage,
    options?: EmailDispatchOptions,
  ): Promise<EmailProviderResponse> {
    const key = options?.idempotencyKey ?? '';
    this.attemptedKeys.push(key);
    const at = this.clock().getTime();
    const acceptedAt = this.acceptedAt.get(key);
    if (
      acceptedAt !== undefined &&
      at - acceptedAt < PROVIDER_IDEMPOTENCY_RETENTION_MS
    ) {
      this.suppressedKeys.push(key);
      return { status: 202, retryAfter: undefined };
    }
    this.delivered.push({ recipient: message.recipient, key });
    this.acceptedAt.set(key, at);
    return { status: 202, retryAfter: undefined };
  }
}

function poller(owner: string, sender: EmailSenderPort): EmailDeliveryPoller {
  return new EmailDeliveryPoller(
    store,
    new PostgresEmailCredentialRepository(client, findInvitationCredential),
    cipher,
    sender,
    allowSendRateReservation,
    allowProviderOutagePermit,
    now,
    { hash: sha256 },
    {
      owner,
      invitationEmailRateLimiter: allowInvitationEmailRateLimit,
      notices: noticeResolvers(),
    },
  );
}

async function seedNotice(
  email: string,
  options: {
    readonly createdAt?: Date;
    readonly sealedWith?: EmailPayloadCipherPort;
    readonly providerMessageId?: string;
  } = {},
): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'password_changed_notification';
  await pool.query(
    `INSERT INTO email_delivery_requests
       (id, kind, status, payload_ciphertext, created_at, provider_message_id)
     VALUES ($1, $2, 'queued', $3, $4, $5)`,
    [
      id,
      kind,
      (options.sealedWith ?? cipher).encrypt(JSON.stringify({ email }), {
        id,
        kind,
      }),
      options.createdAt ?? RESTORED_AT,
      options.providerMessageId ?? null,
    ],
  );
  return id;
}

async function seedNearExpiry(
  email: string,
  options: {
    readonly createdAt?: Date;
    readonly sealedWith?: EmailPayloadCipherPort;
  } = {},
): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'api_key_near_expiry_notification';
  const userAccountId = `usr_notice_${ulid()}`;
  nearExpiryRecipients.set(userAccountId, email);
  const payload = {
    organizationId: 'org_notice',
    userAccountId,
    apiKeyIds: ['key_notice'],
  };
  await pool.query(
    `INSERT INTO email_delivery_requests
       (id, kind, status, payload_ciphertext, created_at)
     VALUES ($1, $2, 'queued', $3, $4)`,
    [
      id,
      kind,
      (options.sealedWith ?? cipher).encrypt(JSON.stringify(payload), {
        id,
        kind,
      }),
      options.createdAt ?? RESTORED_AT,
    ],
  );
  return id;
}

async function seedInvite(
  email: string,
  options: {
    readonly createdAt?: Date;
    readonly sealedWith?: EmailPayloadCipherPort;
    readonly leaseOwner?: string;
    readonly leaseExpiresAt?: Date;
  } = {},
): Promise<string> {
  const id = `edr_${ulid()}`;
  const kind = 'organization_invite_email';
  const organizationId = `org_${ulid()}`;
  const inviterId = `usr_${ulid()}`;
  const expiresAt = new Date(RESTORE_POINT.getTime() + 24 * HOUR);
  const payload = {
    email,
    token: `raw-token-${ulid()}`,
    expiresAt: expiresAt.toISOString(),
    organizationName: 'Resonance',
    role: 'member',
  };
  await pool.query(
    `INSERT INTO email_delivery_requests
       (id, kind, status, payload_ciphertext, created_at, organization_id,
        inviter_id, lease_owner, lease_expires_at)
     VALUES ($1, $2, 'queued', $3, $4, $5, $6, $7, $8)`,
    [
      id,
      kind,
      (options.sealedWith ?? cipher).encrypt(JSON.stringify(payload), {
        id,
        kind,
      }),
      options.createdAt ?? RESTORED_AT,
      organizationId,
      inviterId,
      options.leaseOwner ?? 'restored-worker',
      options.leaseExpiresAt ?? new Date(RESTORE_POINT.getTime() + 6 * HOUR),
    ],
  );
  return id;
}

async function seedVerification(
  email: string,
  options: {
    readonly createdAt?: Date;
    readonly sealedWith?: EmailPayloadCipherPort;
  } = {},
): Promise<string> {
  const id = `edr_${ulid()}`;
  const userId = `usr_${ulid()}`;
  const rawToken = `raw-token-${ulid()}`;
  const expiresAt = new Date(RESTORE_POINT.getTime() + 24 * HOUR);
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [userId, `user-${ulid().toLowerCase()}`, RESTORE_POINT],
  );
  await pool.query(
    `INSERT INTO email_verification_tokens
       (id, user_account_id, token_hash, expires_at, consumed_at, created_at)
     VALUES ($1, $2, $3, $4, NULL, $5)`,
    [`evt_${ulid()}`, userId, sha256(rawToken), expiresAt, RESTORE_POINT],
  );
  await pool.query(
    `INSERT INTO email_delivery_requests
       (id, kind, status, payload_ciphertext, created_at)
     VALUES ($1, 'verification_email', 'queued', $2, $3)`,
    [
      id,
      (options.sealedWith ?? cipher).encrypt(
        JSON.stringify({
          email,
          token: rawToken,
          expiresAt: expiresAt.toISOString(),
        }),
        { id, kind: 'verification_email' },
      ),
      options.createdAt ?? RESTORED_AT,
    ],
  );
  return id;
}

type RequestRow = Record<string, unknown>;

async function snapshotOutbox(): Promise<RequestRow[]> {
  const { rows } = await pool.query<RequestRow>(
    'SELECT * FROM email_delivery_requests ORDER BY id',
  );
  return rows;
}

async function restoreSnapshot(rows: readonly RequestRow[]): Promise<void> {
  await pool.query('DELETE FROM email_delivery_requests');
  const first = rows[0];
  if (first === undefined) return;
  const columns = Object.keys(first);
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
  for (const row of rows) {
    await pool.query(
      `INSERT INTO email_delivery_requests (${columns.join(', ')})
       VALUES (${placeholders})`,
      columns.map((column) => row[column]),
    );
  }
}

interface StoredRequest {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly payload_ciphertext: string | null;
  readonly cancel_reason: string | null;
  readonly completed_at: Date | null;
  readonly lease_owner: string | null;
  readonly lease_expires_at: Date | null;
  readonly organization_id: string | null;
  readonly inviter_id: string | null;
  readonly provider_message_id: string | null;
}

async function stored(id: string): Promise<StoredRequest> {
  const { rows } = await pool.query<StoredRequest>(
    `SELECT id, kind, status, payload_ciphertext, cancel_reason, completed_at,
            lease_owner, lease_expires_at, organization_id, inviter_id,
            provider_message_id
     FROM email_delivery_requests WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('expected a stored request');
  return row;
}

function recover(options: {
  readonly apply: boolean;
  readonly discardMissingKey?: boolean;
}) {
  return recovery.recover({
    restorePoint: RESTORE_POINT,
    fenceTime: FENCE_TIME,
    now: now(),
    apply: options.apply,
    discardMissingKey: options.discardMissingKey ?? false,
    retainedKeyVersions,
  });
}

async function acceptedThenRestored(
  accepted: string,
): Promise<SimulatedResend> {
  const provider = new SimulatedResend(now);
  const snapshot = await snapshotOutbox();
  advanceTo(HOUR);
  await poller('restore-accept', provider).runOnce({
    requestIds: [accepted],
  });
  expect(provider.delivered).toEqual([
    { recipient: 'accepted@example.com', key: accepted },
  ]);
  expect((await stored(accepted)).status).toBe('provider_accepted');
  await restoreSnapshot(snapshot);
  expect((await stored(accepted)).status).toBe('queued');
  expect((await stored(accepted)).payload_ciphertext).not.toBeNull();
  return provider;
}

describe('email restore recovery rehearsal (#2439)', () => {
  it('keeps the accepted email from being delivered twice inside the window and sends the genuinely unsent notice', async () => {
    const accepted = await seedNotice('accepted@example.com');
    const unsent = await seedNotice('unsent@example.com');
    const token = await seedVerification('token@example.com');
    const provider = await acceptedThenRestored(accepted);

    advanceTo(2 * HOUR);
    const result = await recover({ apply: true });
    expect(result).toMatchObject({
      queued: 3,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 2,
      blockedMissingKey: 0,
      missingKeyVersions: [],
      written: true,
      blocked: false,
    });
    expect(result.cancellations).toEqual([
      {
        id: token,
        kind: 'verification_email',
        reason: 'restore_token_invalidated',
      },
    ]);
    expect(await stored(token)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'restore_token_invalidated',
      payload_ciphertext: null,
      completed_at: new Date(RESTORE_POINT.getTime() + 2 * HOUR),
      lease_owner: null,
      lease_expires_at: null,
      organization_id: null,
      inviter_id: null,
    });
    expect(await stored(accepted)).toMatchObject({
      status: 'queued',
      cancel_reason: null,
    });
    expect((await stored(accepted)).payload_ciphertext).not.toBeNull();
    expect((await stored(unsent)).status).toBe('queued');

    const summary = await poller('restore-dispatch', provider).runOnce();
    expect(summary.providerAccepted).toBe(2);
    expect(provider.delivered).toHaveLength(2);
    expect(provider.delivered.map(({ key }) => key).sort()).toEqual(
      [accepted, unsent].sort(),
    );
    expect(provider.suppressedKeys).toEqual([accepted]);
    expect(provider.attemptedKeys).not.toContain(token);
    expect(
      provider.delivered.filter(({ key }) => key === accepted),
    ).toHaveLength(1);
    expect((await stored(accepted)).status).toBe('provider_accepted');
    expect((await stored(unsent)).status).toBe('provider_accepted');
    expect(await stored(token)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'restore_token_invalidated',
      payload_ciphertext: null,
    });
  });

  it('changes nothing on a second apply and cancels the rows left queued once the Restore point is twenty hours old', async () => {
    const accepted = await seedNearExpiry('accepted@example.com');
    const unsent = await seedNearExpiry('unsent@example.com');
    const token = await seedVerification('token@example.com');
    const provider = await acceptedThenRestored(accepted);

    advanceTo(2 * HOUR);
    const first = await recover({ apply: true });
    expect(first).toMatchObject({ leftQueued: 2, written: true });
    expect(first.cancellations).toEqual([
      {
        id: token,
        kind: 'verification_email',
        reason: 'restore_token_invalidated',
      },
    ]);

    const beforeSecond = await snapshotOutbox();
    const second = await recover({ apply: true });
    expect(second).toMatchObject({
      queued: 2,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 2,
      blockedMissingKey: 0,
      missingKeyVersions: [],
      cancellations: [],
      written: false,
      blocked: false,
    });
    expect(await snapshotOutbox()).toEqual(beforeSecond);

    advanceTo(20 * HOUR);
    const atWindow = await recover({ apply: true });
    expect(atWindow).toMatchObject({
      queued: 2,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 0,
      missingKeyVersions: [],
      written: true,
      blocked: false,
    });
    expect(atWindow.cancellations).toHaveLength(2);
    expect(atWindow.cancellations).toEqual(
      expect.arrayContaining([
        {
          id: accepted,
          kind: 'api_key_near_expiry_notification',
          reason: 'restore_idempotency_expired',
        },
        {
          id: unsent,
          kind: 'api_key_near_expiry_notification',
          reason: 'restore_idempotency_expired',
        },
      ]),
    );
    const cancelledAt = new Date(RESTORE_POINT.getTime() + 20 * HOUR);
    for (const id of [accepted, unsent]) {
      expect(await stored(id)).toMatchObject({
        status: 'cancelled',
        cancel_reason: 'restore_idempotency_expired',
        payload_ciphertext: null,
        completed_at: cancelledAt,
        lease_owner: null,
        lease_expires_at: null,
        organization_id: null,
        inviter_id: null,
      });
    }
    expect(await stored(token)).toMatchObject({
      cancel_reason: 'restore_token_invalidated',
    });

    advanceTo(25 * HOUR);
    const lateSummary = await poller('restore-late', provider).runOnce();
    expect(lateSummary.claimed).toBe(0);
    expect(provider.delivered).toEqual([
      { recipient: 'accepted@example.com', key: accepted },
    ]);
    expect(provider.attemptedKeys).toEqual([accepted]);
  });

  it('delivers the accepted near-expiry notice a second time at 25 hours when recovery is skipped', async () => {
    const accepted = await seedNearExpiry('accepted@example.com');
    const unsent = await seedNearExpiry('unsent@example.com');
    await seedVerification('token@example.com');
    const provider = await acceptedThenRestored(accepted);

    advanceTo(25 * HOUR);
    const summary = await poller('restore-control', provider).runOnce();
    expect(summary.claimed).toBe(2);
    expect(summary.providerAccepted).toBe(2);
    expect(
      provider.delivered.filter(({ key }) => key === accepted),
    ).toHaveLength(2);
    expect(provider.delivered.filter(({ key }) => key === unsent)).toHaveLength(
      1,
    );
    expect(
      provider.attemptedKeys.filter((key) => key === accepted),
    ).toHaveLength(2);
  });

  it('blocks the apply on a missing payload key, then discards it and cancels token rows without needing the key', async () => {
    const foreignNotice = await seedNotice('foreign@example.com', {
      sealedWith: foreignCipher,
    });
    const foreignToken = await seedVerification('foreign-token@example.com', {
      sealedWith: foreignCipher,
    });
    const plainNotice = await seedNotice('plain@example.com');

    advanceTo(2 * HOUR);
    const before = await snapshotOutbox();
    const blocked = await recover({ apply: true });
    expect(blocked).toMatchObject({
      queued: 3,
      leftQueued: 1,
      blockedMissingKey: 1,
      missingKeyVersions: ['unseen-2026-11'],
      written: false,
      blocked: true,
    });
    expect(blocked.cancellations).toEqual([
      {
        id: foreignToken,
        kind: 'verification_email',
        reason: 'restore_token_invalidated',
      },
    ]);
    expect(await snapshotOutbox()).toEqual(before);

    const discarded = await recover({ apply: true, discardMissingKey: true });
    expect(discarded).toMatchObject({
      queued: 3,
      leftQueued: 1,
      blockedMissingKey: 0,
      missingKeyVersions: ['unseen-2026-11'],
      written: true,
      blocked: false,
    });
    expect(discarded.cancellations).toHaveLength(2);
    expect(discarded.cancellations).toEqual(
      expect.arrayContaining([
        {
          id: foreignToken,
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
        {
          id: foreignNotice,
          kind: 'password_changed_notification',
          reason: 'restore_key_unavailable',
        },
      ]),
    );
    expect(await stored(foreignNotice)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'restore_key_unavailable',
      payload_ciphertext: null,
      completed_at: new Date(RESTORE_POINT.getTime() + 2 * HOUR),
      lease_owner: null,
      lease_expires_at: null,
      organization_id: null,
      inviter_id: null,
    });
    expect(await stored(foreignToken)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'restore_token_invalidated',
      payload_ciphertext: null,
    });
    expect((await stored(plainNotice)).status).toBe('queued');
  });

  it('does not need the missing key for a row the twenty-hour rule cancels', async () => {
    const foreignNotice = await seedNotice('foreign-late@example.com', {
      sealedWith: foreignCipher,
    });

    advanceTo(20 * HOUR);
    const result = await recover({ apply: true });
    expect(result).toMatchObject({
      queued: 1,
      leftQueued: 0,
      blockedMissingKey: 0,
      missingKeyVersions: [],
      written: true,
      blocked: false,
    });
    expect(result.cancellations).toEqual([
      {
        id: foreignNotice,
        kind: 'password_changed_notification',
        reason: 'restore_idempotency_expired',
      },
    ]);
    expect(await stored(foreignNotice)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'restore_idempotency_expired',
      payload_ciphertext: null,
    });
  });

  it('leaves a recovery-created row and an already-accepted row alone, and the poller sends only the first', async () => {
    const fenced = await seedNotice('fenced@example.com', {
      createdAt: FENCE_TIME,
    });
    const acceptedRecorded = await seedNotice('recorded@example.com', {
      providerMessageId: 're_recorded_restore_probe',
    });

    advanceTo(2 * HOUR);
    const result = await recover({ apply: true });
    expect(result).toMatchObject({
      queued: 2,
      leftFenced: 1,
      leftAccepted: 1,
      leftQueued: 0,
      cancellations: [],
      written: false,
      blocked: false,
    });
    expect((await stored(fenced)).status).toBe('queued');
    expect(await stored(acceptedRecorded)).toMatchObject({
      status: 'queued',
      provider_message_id: 're_recorded_restore_probe',
    });

    const provider = new SimulatedResend(now);
    const summary = await poller('restore-left-alone', provider).runOnce();
    expect(summary.providerAccepted).toBe(2);
    expect(provider.delivered).toEqual([
      { recipient: 'fenced@example.com', key: fenced },
    ]);
    expect(provider.attemptedKeys).toEqual([fenced]);
    expect((await stored(fenced)).status).toBe('provider_accepted');
    expect(await stored(acceptedRecorded)).toMatchObject({
      status: 'provider_accepted',
      provider_message_id: 're_recorded_restore_probe',
      payload_ciphertext: null,
    });
  });

  it('reports the plan of a dry run and leaves every row unchanged', async () => {
    const token = await seedVerification('dry-token@example.com');
    const foreignNotice = await seedNotice('dry-foreign@example.com', {
      sealedWith: foreignCipher,
    });
    const plainNotice = await seedNotice('dry-plain@example.com');

    advanceTo(2 * HOUR);
    const before = await snapshotOutbox();
    const dry = await recover({ apply: false, discardMissingKey: true });
    expect(dry).toMatchObject({
      queued: 3,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 1,
      blockedMissingKey: 0,
      missingKeyVersions: ['unseen-2026-11'],
      written: false,
      blocked: false,
    });
    expect(dry.cancellations).toHaveLength(2);
    expect(dry.cancellations).toEqual(
      expect.arrayContaining([
        {
          id: token,
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
        {
          id: foreignNotice,
          kind: 'password_changed_notification',
          reason: 'restore_key_unavailable',
        },
      ]),
    );
    expect(await snapshotOutbox()).toEqual(before);

    advanceTo(20 * HOUR);
    const lateDry = await recover({ apply: false });
    expect(lateDry).toMatchObject({
      queued: 3,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 0,
      blockedMissingKey: 0,
      missingKeyVersions: [],
      written: false,
      blocked: false,
    });
    expect(lateDry.cancellations).toHaveLength(3);
    expect(lateDry.cancellations).toEqual(
      expect.arrayContaining([
        {
          id: token,
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        },
        {
          id: foreignNotice,
          kind: 'password_changed_notification',
          reason: 'restore_idempotency_expired',
        },
        {
          id: plainNotice,
          kind: 'password_changed_notification',
          reason: 'restore_idempotency_expired',
        },
      ]),
    );
    expect(await snapshotOutbox()).toEqual(before);
  });

  it('ignores a restored lease and clears invitation columns when it cancels an invite', async () => {
    const invite = await seedInvite('invite@example.com', {
      leaseOwner: 'restored-worker',
      leaseExpiresAt: new Date(RESTORE_POINT.getTime() + 6 * HOUR),
    });

    advanceTo(2 * HOUR);
    const result = await recover({ apply: true });
    expect(result).toMatchObject({
      queued: 1,
      leftFenced: 0,
      leftAccepted: 0,
      leftQueued: 0,
      blockedMissingKey: 0,
      missingKeyVersions: [],
      written: true,
      blocked: false,
    });
    expect(result.cancellations).toEqual([
      {
        id: invite,
        kind: 'organization_invite_email',
        reason: 'restore_token_invalidated',
      },
    ]);
    expect(await stored(invite)).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'restore_token_invalidated',
      payload_ciphertext: null,
      completed_at: new Date(RESTORE_POINT.getTime() + 2 * HOUR),
      lease_owner: null,
      lease_expires_at: null,
      organization_id: null,
      inviter_id: null,
    });
  });

  it('shows the three restore reasons through the durable cancellation gauge with bounded labels', async () => {
    const token = await seedVerification('gauge-token@example.com');
    const foreignNotice = await seedNotice('gauge-foreign@example.com', {
      sealedWith: foreignCipher,
    });
    const lateNotice = await seedNotice('gauge-late@example.com');
    await pool.query(
      `INSERT INTO email_delivery_requests
         (id, kind, status, payload_ciphertext, cancel_reason, created_at, completed_at)
       VALUES ($1, 'password_changed_notification', 'cancelled', NULL,
               'legacy_reason', $2, $2)`,
      [`edr_${ulid()}`, RESTORED_AT],
    );

    advanceTo(2 * HOUR);
    await recover({ apply: true, discardMissingKey: true });
    advanceTo(20 * HOUR);
    await recover({ apply: true, discardMissingKey: true });

    setEmailOutboxCancellationSource(() =>
      readEmailOutboxCancellationTimestamps(client),
    );
    try {
      const secondHour = String(
        Math.floor((RESTORE_POINT.getTime() + 2 * HOUR) / 1000),
      );
      const twentiethHour = String(
        Math.floor((RESTORE_POINT.getTime() + 20 * HOUR) / 1000),
      );
      expect(
        await sample('aihub_email_delivery_cancelled_timestamp_seconds', {
          kind: 'verification_email',
          reason: 'restore_token_invalidated',
        }),
      ).toBe(secondHour);
      expect(
        await sample('aihub_email_delivery_cancelled_timestamp_seconds', {
          kind: 'password_changed_notification',
          reason: 'restore_key_unavailable',
        }),
      ).toBe(secondHour);
      expect(
        await sample('aihub_email_delivery_cancelled_timestamp_seconds', {
          kind: 'password_changed_notification',
          reason: 'restore_idempotency_expired',
        }),
      ).toBe(twentiethHour);
      expect(
        await sample('aihub_email_delivery_cancelled_timestamp_seconds', {
          kind: 'password_changed_notification',
          reason: 'legacy_reason',
        }),
      ).toBeUndefined();
      expect(
        (await readEmailOutboxCancellationTimestamps(client)).map(
          ({ reason }) => reason,
        ),
      ).not.toContain('legacy_reason');
    } finally {
      setEmailOutboxCancellationSource(undefined);
    }
    expect((await stored(token)).cancel_reason).toBe(
      'restore_token_invalidated',
    );
    expect((await stored(foreignNotice)).cancel_reason).toBe(
      'restore_key_unavailable',
    );
    expect((await stored(lateNotice)).cancel_reason).toBe(
      'restore_idempotency_expired',
    );
  });
});
