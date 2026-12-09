import { createHash } from 'node:crypto';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { AppModule } from '@/app.module';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { generateRequestId } from '@/common/request-context/request-id';
import type {
  EmailDeliveryKind,
  EmailPayloadCipherPort,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  EMAIL_SENDER,
  type EmailProviderResponse,
  type EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import {
  createOperatorUserAccountClosureRepository,
  createUserAccountErasure,
} from '@/modules/auth/public/user-account-status';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimitScope,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { verifiedUserAccessToken } from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import {
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  ORGANIZATION_INVITATION_CREATION_RECORD,
  type OrganizationInvitationCreationRecordPort,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import { PostgresOrganizationInvitationCreateRepository } from '@/modules/identity/invitations/infrastructure/postgres-organization-invitation-create.repository';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import { interceptStatements } from '@/modules/persistence/testing/query-fake-client';
import type { EmailOutboxRuntimeSecrets } from '@/modules/secrets/application/runtime-secret-provider.port';
import type { PrismaClient } from '@prisma-client/client';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../../auth/postgres-auth.client';
import { createDatabaseTestEmailOutbox } from '../../shared/email-outbox';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';

const ORGANIZATION_ID = 'org_acme';
const INVITE_URL = `/v1/organizations/${ORGANIZATION_ID}/invitations`;
const INVITEE = 'invitee@example.com';
const BEARER = 'Bearer valid.token.value';

/**
 * The real client, with one lever: failing the outbox insert is how the suite
 * checks that the invitation and its audit event are rolled back with it. The
 * insert is a model-delegate call, so the hook sits in front of every statement.
 */
class SwitchableIdentityClient {
  failOutboxInserts = false;

  private readonly intercepted: PrismaClient;

  constructor(private readonly inner: IdentityFixtureClient) {
    this.intercepted = interceptStatements(inner, (statement) => {
      const insertsOutboxRow =
        statement.kind === 'raw'
          ? statement.text.includes('INSERT INTO email_delivery_requests')
          : statement.model === 'emailDeliveryRequest' &&
            statement.action === 'create';
      if (this.failOutboxInserts && insertsOutboxRow) {
        throw new Error('email delivery request store is unavailable');
      }
    });
  }

  /** The Prisma client a repository takes. */
  asPrisma(): PrismaClient {
    return this.intercepted;
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

class RecordingSender implements EmailSenderPort {
  calls: string[] = [];

  async send(): Promise<EmailProviderResponse> {
    this.calls.push('send');
    return { status: 202, retryAfter: undefined };
  }
}

class CountingRateLimiter implements AuthRateLimiterPort {
  consumed: Partial<Record<AuthRateLimitScope, number>> = {};
  denyEmailKey: string | undefined;

  async check(): Promise<{ readonly allowed: true }> {
    return { allowed: true };
  }

  async consume(
    input: Parameters<AuthRateLimiterPort['consume']>[0],
  ): Promise<{ readonly allowed: boolean }> {
    this.consumed[input.scope] = (this.consumed[input.scope] ?? 0) + 1;
    return { allowed: input.key !== this.denyEmailKey };
  }
}

interface SealedRequest {
  readonly id: string;
  readonly kind: EmailDeliveryKind;
  readonly status: string;
  readonly payload_ciphertext: string | null;
  readonly credential_id: string | null;
}

let pool: Pool;
let app: NestFastifyApplication;
let identityClient: SwitchableIdentityClient;
let sender: RecordingSender;
let rateLimiter: CountingRateLimiter;
let cipher: EmailPayloadCipherPort;
let outboxSecrets: EmailOutboxRuntimeSecrets;
let authClient: PostgresAuthClient;
const ownerId = `usr_${ulid()}`;

beforeAll(async () => {
  process.env['DATABASE_URL'] = testDatabaseUrl();
  pool = createTestPool();

  sender = new RecordingSender();
  rateLimiter = new CountingRateLimiter();
  identityClient = new SwitchableIdentityClient(
    createPostgresIdentityClient(testDatabaseUrl()),
  );
  const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
  outboxSecrets = secrets;
  cipher = createEmailPayloadCipher(secrets);
  authClient = createPostgresAuthClient(testDatabaseUrl());

  const invitations: OrganizationInvitationCreationRecordPort =
    new PostgresOrganizationInvitationCreateRepository(
      identityClient.asPrisma(),
      createDatabaseTestEmailOutbox(secrets),
    );
  const verifier: UserAccessTokenVerifierPort = {
    verify: async (token: string) => {
      if (token !== 'valid.token.value') {
        throw new Error('invalid token');
      }
      return verifiedUserAccessToken(ownerId, 'jti_01');
    },
  };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ORGANIZATION_INVITATION_CREATION_RECORD)
    .useValue(invitations)
    .overrideProvider(AUTH_RATE_LIMITER)
    .useValue(rateLimiter)
    .overrideProvider(EMAIL_SENDER)
    .useValue(sender)
    .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
    .useValue(verifier)
    .compile();

  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({ genReqId: () => generateRequestId() }),
  );
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
  await identityClient?.close();
  await authClient?.close();
  await pool?.end();
});

/** An active owner of an active Organization: the only caller who may invite. */
async function seedOwner(): Promise<void> {
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', now(), now())`,
    [ownerId, `owner-${ownerId.slice(4, 16).toLowerCase()}`],
  );
  await pool.query(
    `INSERT INTO auth_identities (
       id, user_account_id, provider, canonical_email, password_hash,
       created_at, updated_at
     ) VALUES ($1, $2, 'password', $3, $4, now(), now())`,
    [`auth_${ulid()}`, ownerId, 'owner@example.com', ARGON2ID_DUMMY_HASH],
  );
  await pool.query(
    `INSERT INTO organizations (id, name, status) VALUES ($1, 'Acme', 'active')`,
    [ORGANIZATION_ID],
  );
  await pool.query(
    `INSERT INTO organization_members (
       organization_id, user_account_id, role, status, created_at, updated_at
     ) VALUES ($1, $2, 'owner', 'active', now(), now())`,
    [ORGANIZATION_ID, ownerId],
  );
}

beforeEach(async () => {
  await resetIdentityTables(pool);
  await seedOwner();
  identityClient.failOutboxInserts = false;
  sender.calls = [];
  rateLimiter.consumed = {};
  rateLimiter.denyEmailKey = undefined;
});

function invite(headers: Record<string, string> = {}, email = INVITEE) {
  return app.inject({
    method: 'POST',
    url: INVITE_URL,
    headers: { authorization: BEARER, ...headers },
    payload: { email, role: 'member' },
  });
}

async function queuedRequests(): Promise<readonly SealedRequest[]> {
  const result = await pool.query<SealedRequest>(
    'SELECT id, kind, status, payload_ciphertext, credential_id FROM email_delivery_requests ORDER BY created_at',
  );
  return result.rows;
}

async function countRows(table: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM ${table}`,
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** What a worker would read back out of the row once it claims the request. */
function sealedPayload(row: SealedRequest | undefined): {
  readonly email: string;
  readonly organizationName: string;
  readonly role: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly inviterUsername: string;
} {
  if (row?.payload_ciphertext === null || row === undefined) {
    throw new Error('the request carried no ciphertext');
  }
  return JSON.parse(
    cipher.decrypt(row.payload_ciphertext, { id: row.id, kind: row.kind }),
  ) as {
    email: string;
    organizationName: string;
    role: string;
    token: string;
    expiresAt: string;
    inviterUsername: string;
  };
}

describe('organization invitation email outbox over HTTP', () => {
  it('commits the invitation, its audit event, and its request together', async () => {
    const response = await invite();

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      data: {
        organization_id: ORGANIZATION_ID,
        email: INVITEE,
        role: 'member',
        status: 'pending',
        email_delivery_status: 'queued',
      },
    });
    expect(await countRows('organization_invitations')).toBe(1);
    expect(await countRows('organization_audit_events')).toBe(1);

    const requests = await queuedRequests();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: 'organization_invite_email',
      status: 'queued',
    });
    // The payload is ciphertext on disk; only the keyring resolves it.
    expect(requests[0]?.payload_ciphertext).not.toContain(INVITEE);
    expect(sealedPayload(requests[0])).toMatchObject({
      email: INVITEE,
      organizationName: 'Acme',
      role: 'member',
      // The inviter travels with the payload, so the email can name who sent
      // the invitation (ADR-0121).
      inviterUsername: `owner-${ownerId.slice(4, 16).toLowerCase()}`,
    });
    expect(sealedPayload(requests[0]).token).toEqual(expect.any(String));
    // The provider is no longer called in the request path.
    expect(sender.calls).toHaveLength(0);

    // Support can follow the invitation to its request and back (#441).
    const invitation = await pool.query<{ id: string }>(
      'SELECT id FROM organization_invitations',
    );
    expect(requests[0]?.credential_id).toBe(invitation.rows[0]?.id);
    const audit = await pool.query<{ detail: Record<string, unknown> }>(
      'SELECT detail FROM organization_audit_events',
    );
    expect(audit.rows[0]?.detail).toEqual({
      role: 'member',
      emailDeliveryRequestId: requests[0]?.id,
    });
  });

  it('emails the credential it committed rather than a re-minted one', async () => {
    const response = await invite();

    const sealed = sealedPayload((await queuedRequests())[0]);
    const stored = await pool.query<{ token_hash: string }>(
      'SELECT token_hash FROM organization_invitations',
    );
    // The emailed token is the committed one: hashing what the worker will read
    // out of the ciphertext must produce the hash the invitation row stores.
    expect(
      createHash('sha256').update(sealed.token, 'utf8').digest('hex'),
    ).toBe(stored.rows[0]?.token_hash);
    const responseBody = response.json<{ data: { invitation_id: string } }>();
    expect(responseBody.data.invitation_id).toMatch(
      /^oiv_[0-9A-HJKMNP-TV-Z]{26}$/,
    );
  });

  it('preserves an actionable invitation when the Organization/email limit rejects a resend', async () => {
    const original = await invite();
    const originalBody = original.json<{ data: { invitation_id: string } }>();
    const originalInvitation = await pool.query<{
      id: string;
      token_hash: string;
      consumed_at: Date | null;
    }>(
      'SELECT id, token_hash, consumed_at FROM organization_invitations WHERE id = $1',
      [originalBody.data.invitation_id],
    );

    rateLimiter.denyEmailKey = JSON.stringify([ORGANIZATION_ID, INVITEE]);
    const rejectedResend = await invite();

    expect(rejectedResend.statusCode).toBe(429);
    const currentInvitation = await pool.query<{
      id: string;
      token_hash: string;
      consumed_at: Date | null;
    }>(
      'SELECT id, token_hash, consumed_at FROM organization_invitations WHERE email = $1',
      [INVITEE],
    );
    expect(currentInvitation.rows).toEqual(originalInvitation.rows);
    expect(await queuedRequests()).toHaveLength(1);
  });

  it('rolls the invitation and its audit event back when the outbox write fails', async () => {
    identityClient.failOutboxInserts = true;

    const response = await invite();

    expect(response.statusCode).toBe(500);
    expect(response.json<{ error: { code: string } }>().error.code).toBe(
      'INTERNAL_ERROR',
    );
    expect(response.payload).not.toContain('email delivery request store');
    expect(await countRows('organization_invitations')).toBe(0);
    expect(await countRows('organization_audit_events')).toBe(0);
    expect(await countRows('email_delivery_requests')).toBe(0);
  });

  it('replays the original result for the same key without a second request', async () => {
    const key = { 'idempotency-key': 'invite-once-key' };

    const first = await invite(key);
    const consumedAfterFirst = { ...rateLimiter.consumed };
    const second = await invite(key);

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replay']).toBe('true');
    // The original result, correlation id aside: that one is per request.
    expect(second.json<{ data: unknown }>().data).toEqual(
      first.json<{ data: unknown }>().data,
    );
    expect(await countRows('organization_invitations')).toBe(1);
    expect(await queuedRequests()).toHaveLength(1);
    expect(consumedAfterFirst).toEqual({
      bearer_user: 1,
      organization_invitation_user: 1,
      organization_invitation_organization: 1,
      organization_invitation_email: 1,
    });
    // Replay preserves invitation allowances (ADR-0074), but spends the
    // Bearer Request Rate Limit on each authenticated attempt (ADR-0206).
    expect(rateLimiter.consumed).toEqual({
      ...consumedAfterFirst,
      bearer_user: 2,
    });
  });
});

describe('invitation replay after the recipient is erased (#2217)', () => {
  /** The invited person holds an account, so closure and erasure reach them. */
  async function seedRecipient(): Promise<string> {
    const id = `usr_${ulid()}`;
    await pool.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', now(), now())`,
      [id, `invitee-${id.slice(4, 16).toLowerCase()}`],
    );
    await pool.query(
      `INSERT INTO auth_identities (
         id, user_account_id, provider, canonical_email, password_hash,
         created_at, updated_at
       ) VALUES ($1, $2, 'password', $3, $4, now(), now())`,
      [`auth_${ulid()}`, id, INVITEE, ARGON2ID_DUMMY_HASH],
    );
    return id;
  }

  async function closeAndErase(userAccountId: string): Promise<void> {
    await expect(
      createOperatorUserAccountClosureRepository(
        authClient,
        releaseClosingAccountMemberships,
      ).closeUserAccount({
        user: userAccountId,
        actorUsername: `owner-${ownerId.slice(4, 16).toLowerCase()}`,
        reason: 'subject_request',
        requestId: `req_${ulid()}`,
        occurredAt: new Date(),
        dryRun: false,
      }),
    ).resolves.toMatchObject({ kind: 'closed' });
    await expect(
      createUserAccountErasure(
        authClient,
        () => outboxSecrets,
        {
          lockInvitationRecipient,
          findInvitationCredentials,
          redactAccountAudit,
          eraseAccountInvitations,
        },
        async () => 'already absent',
      ).erase(userAccountId),
    ).resolves.toMatchObject({ kind: 'erased' });
  }

  async function storedReplays(key: string): Promise<readonly unknown[]> {
    const result = await pool.query<{ response_body: unknown }>(
      `SELECT response_body FROM idempotency_records
       WHERE operation = 'organizations.invitations.create'
         AND idempotency_key = $1`,
      [key],
    );
    return result.rows.map((row) => row.response_body);
  }

  it('keeps no recipient email and replays the original result without a send', async () => {
    const recipientId = await seedRecipient();
    const keyValue = 'invite-erased-recipient';
    const key = { 'idempotency-key': keyValue };

    const first = await invite(key);
    expect(first.statusCode).toBe(201);
    await closeAndErase(recipientId);

    const replays = await storedReplays(keyValue);
    expect(replays).toHaveLength(1);
    expect(JSON.stringify(replays)).not.toContain(INVITEE);
    const invitationsBefore = await countRows('organization_invitations');
    const requestsBefore = await countRows('email_delivery_requests');

    const retry = await invite(key);

    expect(retry.statusCode).toBe(201);
    expect(retry.headers['idempotent-replay']).toBe('true');
    expect(retry.json<{ data: unknown }>().data).toEqual(
      first.json<{ data: unknown }>().data,
    );
    // The replay creates no invitation or delivery request.
    expect(await countRows('organization_invitations')).toBe(invitationsBefore);
    expect(await countRows('email_delivery_requests')).toBe(requestsBefore);
  });

  it('refuses the same key for another address, since the snapshot no longer names one', async () => {
    const key = { 'idempotency-key': 'invite-other-address' };
    expect((await invite(key)).statusCode).toBe(201);

    const other = await invite(key, 'someone-else@example.com');

    expect(other.statusCode).toBe(409);
    expect(other.headers['idempotent-replay']).toBeUndefined();
    expect(other.body).not.toContain(INVITEE);
    expect(await countRows('organization_invitations')).toBe(1);
  });
});
