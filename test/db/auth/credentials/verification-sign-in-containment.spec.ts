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
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import { generateRequestId } from '@/common/request-context/request-id';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import { EmailOutbox } from '@/modules/auth/email-delivery/application/outbox/email-outbox';
import {
  EMAIL_OUTBOX,
  type EmailOutboxPort,
} from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { EMAIL_SENDER } from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { PostgresEmailDeliveryRequestRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-delivery-request.repository';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import {
  PASSWORD_HASHER,
  type PasswordHasherPort,
} from '@/modules/auth/local-credentials/application/password-hasher.port';
import { PASSWORD_RESET_TOKEN_REPOSITORY } from '@/modules/auth/password-reset/application/password-reset-token-repository.port';
import { PostgresPasswordResetTokenRepository } from '@/modules/auth/password-reset/infrastructure/postgres-password-reset-token.repository';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  AUTH_CLOCK,
  type AuthClock,
} from '@/modules/auth/shared/application/auth-clock';
import { PostgresUserAccountClosureRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-closure.repository';
import { PostgresUserAccountStatusRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-status.repository';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import {
  type ConsumeVerificationTokenInput,
  VERIFICATION_TOKEN_REPOSITORY,
} from '@/modules/auth/verification/application/verification-token-repository.port';
import {
  type IssuedVerificationToken,
  VERIFICATION_TOKEN,
  type VerificationTokenPort,
} from '@/modules/auth/verification/application/verification-token.port';
import { PostgresVerificationTokenRepository } from '@/modules/auth/verification/infrastructure/postgres-verification-token.repository';
import { REFRESH_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import { WEB_SESSION_CLIENT_SECRET } from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { WEB_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/web-session-repository.port';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import { invalidateAllInvitations } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import { registerTestHttpApplication } from '../../../support/http/register-test-http-application';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import { racePausedFirst } from '../pause-before-commit';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
  withAuthDatabaseClock,
} from '../postgres-auth.client';
import { issueRefreshToken } from '../refresh-token-fixture';

const NOW = new Date('2026-12-04T00:00:00.000Z');
const BINDING = 'b'.repeat(43);
const TOKEN = 'verification-token-for-containment';
const ACTOR = 'operator_alice';
const CLIENT_SECRET = 'verification-containment-bff-secret';

class TestTokenIssuer implements VerificationTokenPort {
  issue(now: Date): IssuedVerificationToken {
    return {
      id: `evt_${ulid()}`,
      raw: TOKEN,
      hash: this.hash(TOKEN),
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
  }

  hash(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }
}

class TestHasher implements PasswordHasherPort {
  async hash(): Promise<string> {
    return ARGON2ID_DUMMY_HASH;
  }

  async verify(): Promise<boolean> {
    return true;
  }

  needsRehash(): boolean {
    return false;
  }
}

const emailOutboxStub: EmailOutboxPort = {
  withAdmission: async (_kind, operation) => operation(),
  reserveAuthenticationEmailRecipient: async () => true,
  queue: async () => 'edr_queued',
  withdraw: async () => undefined,
};

let pool: Pool;
let app: NestFastifyApplication;
let client: PostgresAuthClient;
let status: PostgresUserAccountStatusRepository;

beforeAll(async () => {
  process.env['DATABASE_URL'] = testDatabaseUrl();
  pool = createTestPool();
  client = withAuthDatabaseClock(
    createPostgresAuthClient(testDatabaseUrl()),
    () => NOW,
  );
  const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
  const requests = new PostgresEmailDeliveryRequestRepository(secrets);
  const cipher = createEmailPayloadCipher(secrets);
  const outbox = new EmailOutbox(
    requests,
    cipher,
    prefixedIdGenerator('edr_'),
    {
      admit: async () => undefined,
    },
  );
  const accounts = new PostgresUserAccountRepository(client, emailOutboxStub);
  const verification = new PostgresVerificationTokenRepository(
    client,
    emailOutboxStub,
  );
  const resets = new PostgresPasswordResetTokenRepository(client, outbox);
  const refresh = new PostgresRefreshSessionRepository(client);
  const webSessions = new PostgresWebSessionRepository(client);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(USER_ACCOUNT_REPOSITORY)
    .useValue(accounts)
    .overrideProvider(VERIFICATION_TOKEN_REPOSITORY)
    .useValue(verification)
    .overrideProvider(VERIFICATION_TOKEN)
    .useValue(new TestTokenIssuer())
    .overrideProvider(PASSWORD_RESET_TOKEN_REPOSITORY)
    .useValue(resets)
    .overrideProvider(REFRESH_SESSION_REPOSITORY)
    .useValue(refresh)
    .overrideProvider(WEB_SESSION_REPOSITORY)
    .useValue(webSessions)
    .overrideProvider(WEB_SESSION_CLIENT_SECRET)
    .useValue({ resolve: () => CLIENT_SECRET })
    .overrideProvider(EMAIL_SENDER)
    .useValue({ send: async () => ({ status: 202 }) })
    .overrideProvider(EMAIL_OUTBOX)
    .useValue(outbox)
    .overrideProvider(AUTH_RATE_LIMITER)
    .useValue(ALLOW_ALL_AUTH_RATE_LIMITER)
    .overrideProvider(PASSWORD_HASHER)
    .useValue(new TestHasher())
    .overrideProvider(AUTH_CLOCK)
    .useValue({ now: () => NOW } satisfies AuthClock)
    .compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({ genReqId: () => generateRequestId() }),
  );
  registerTestHttpApplication(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  status = new PostgresUserAccountStatusRepository(
    client,
    invalidateAllInvitations,
  );
});

afterAll(async () => {
  await app?.close();
  await client?.close();
  await pool?.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, 'active', $3, $3)`,
    [`usr_${ulid()}`, ACTOR, NOW],
  );
});

async function registerAndVerify(
  binding: string | null = BINDING,
): Promise<string> {
  const registration = await app.inject({
    method: 'POST',
    url: '/v1/auth/register',
    headers: { 'content-type': 'application/json' },
    payload: {
      email: `${ulid()}@example.test`,
      username: `user_${ulid().toLowerCase()}`,
      password: 'correct horse battery staple',
      ...(binding === null ? {} : { browser_binding: binding }),
    },
  });
  expect(registration.statusCode).toBe(201);
  const verified = await app.inject({
    method: 'POST',
    url: '/v1/auth/verify-email',
    headers: { 'content-type': 'application/json' },
    payload: { token: TOKEN, password: 'correct horse battery staple' },
  });
  expect(verified.statusCode).toBe(204);
  const row = await pool.query<{ id: string; username: string }>(
    `SELECT account.id, account.username
     FROM user_accounts account
     JOIN email_verification_tokens token ON token.user_account_id = account.id
     WHERE token.token_hash = $1`,
    [new TestTokenIssuer().hash(TOKEN)],
  );
  expect(row.rows).toHaveLength(1);
  return row.rows[0]?.username ?? '';
}

async function containAndRestore(
  username: string,
  verificationSignIns = 1,
): Promise<void> {
  await expect(
    status.disableUserAccount({
      user: username,
      actorUsername: ACTOR,
      requestId: `req_${ulid()}`,
      occurredAt: NOW,
    }),
  ).resolves.toMatchObject({
    kind: 'disabled',
    revokedSessions: { verificationSignIns },
  });
  await expect(
    status.restoreUserAccount({
      user: username,
      actorUsername: ACTOR,
      requestId: `req_${ulid()}`,
      occurredAt: NOW,
    }),
  ).resolves.toMatchObject({ kind: 'restored', verificationSignIns: 0 });
}

function verifyRequest(
  url: string,
  extra: Record<string, unknown> = { browser_binding: BINDING },
) {
  return app.inject({
    method: 'POST',
    url,
    headers: {
      'content-type': 'application/json',
      'x-aihub-client-secret': CLIENT_SECRET,
    },
    payload: { token: TOKEN, ...extra },
  });
}

async function sessionRows() {
  return (
    await pool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM refresh_tokens UNION ALL SELECT revoked_at FROM web_sessions',
    )
  ).rows;
}

describe.each([
  ['Refresh Session', '/v1/auth/verify-email', 200],
  ['Web Session', '/v1/auth/web-sessions/verification', 201],
] as const)(
  'Verification Sign-in containment for %s through PostgreSQL and HTTP',
  (kind, url, successStatus) => {
    it('acknowledges verification without credentials after disable and restore', async () => {
      const username = await registerAndVerify();
      await containAndRestore(username);
      const response = await verifyRequest(url);
      expect(response.statusCode).toBe(204);
      expect(response.payload).toBe('');
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(await sessionRows()).toEqual([]);
    });

    it('keeps a session claimed before disable revoked after restore', async () => {
      const username = await registerAndVerify();
      expect((await verifyRequest(url)).statusCode).toBe(successStatus);
      await containAndRestore(username, 0);
      expect(await sessionRows()).toEqual([{ revoked_at: NOW }]);
      expect((await verifyRequest(url)).statusCode).toBe(204);
      expect(await sessionRows()).toEqual([{ revoked_at: NOW }]);
    });

    it('cancels a surviving capability when restoring an account disabled by old code', async () => {
      const username = await registerAndVerify();
      await pool.query(
        "UPDATE user_accounts SET status = 'disabled' WHERE username = $1",
        [username],
      );
      await expect(
        status.restoreUserAccount({
          user: username,
          actorUsername: ACTOR,
          requestId: `req_${ulid()}`,
          occurredAt: NOW,
        }),
      ).resolves.toMatchObject({ kind: 'restored', verificationSignIns: 1 });
      expect((await verifyRequest(url)).statusCode).toBe(204);
      expect(await sessionRows()).toEqual([]);
    });

    it('preserves ordinary deferred sign-in, mismatched binding and single claim', async () => {
      await registerAndVerify();
      expect((await verifyRequest(url, {})).statusCode).toBe(204);
      expect(
        (await verifyRequest(url, { browser_binding: 'c'.repeat(43) }))
          .statusCode,
      ).toBe(204);
      expect(await sessionRows()).toEqual([]);
      expect((await verifyRequest(url)).statusCode).toBe(successStatus);
      expect((await verifyRequest(url)).statusCode).toBe(204);
      expect(await sessionRows()).toEqual([{ revoked_at: null }]);
    });

    it.each(['unbound', 'expired', 'MFA'] as const)(
      'does not sign in with %s',
      async (control) => {
        const username = await registerAndVerify(
          control === 'unbound' ? null : BINDING,
        );
        if (control === 'expired') {
          const account = await client.orm.public.UserAccount.where({
            username,
          })
            .select('id')
            .firstOrThrow();
          await client.orm.public.EmailVerificationToken.where({
            userAccountId: account.id,
          }).updateAll({ expiresAt: NOW });
        } else if (control === 'MFA') {
          await pool.query(
            `INSERT INTO user_mfa_factors (factor_id, user_account_id, secret_key_id, secret_ciphertext, status, created_at, updated_at)
         SELECT $1, id, 'test-key', 'ciphertext', 'enabled', $2, $2 FROM user_accounts WHERE username = $3`,
            [`mfa_${ulid()}`, NOW, username],
          );
        }
        expect((await verifyRequest(url)).statusCode).toBe(
          control === 'expired' ? 400 : 204,
        );
        expect(await sessionRows()).toEqual([]);
        expect(
          await client.orm.public.EmailVerificationToken.where({})
            .select('signedInAt')
            .first(),
        ).toEqual({ signedInAt: null });
      },
    );

    it.each(['claim', 'disable'] as const)(
      'contains the racing claim when %s takes the account lock first',
      async (first) => {
        const username = await registerAndVerify();
        const tokens = new TestTokenIssuer();
        const input: ConsumeVerificationTokenInput = {
          tokenHash: tokens.hash(TOKEN),
          browserBindingHash: tokens.hash(BINDING),
          now: NOW,
          signInSession:
            kind === 'Refresh Session'
              ? {
                  kind: 'refresh',
                  token: issueRefreshToken(
                    new Date(NOW.getTime() + 86_400_000),
                  ),
                  issuedAt: NOW,
                }
              : {
                  kind: 'web-session',
                  sessionId: `wbs_${ulid()}`,
                  token: {
                    raw: 'web-session',
                    hash: tokens.hash('web-session'),
                    expiresAt: new Date(NOW.getTime() + 86_400_000),
                  },
                  issuedAt: NOW,
                },
        };
        const claim = (connection: PostgresAuthClient) =>
          new PostgresVerificationTokenRepository(
            connection,
            emailOutboxStub,
          ).consumeVerificationToken(input);
        const disable = (connection: PostgresAuthClient) =>
          new PostgresUserAccountStatusRepository(
            connection,
            invalidateAllInvitations,
          ).disableUserAccount({
            user: username,
            actorUsername: ACTOR,
            requestId: `req_${ulid()}`,
            occurredAt: NOW,
          });
        const results = await racePausedFirst<unknown, unknown>(
          pool,
          client,
          (paused) => (first === 'claim' ? claim(paused) : disable(paused)),
          () => (first === 'claim' ? disable(client) : claim(client)),
        );
        expect(results[first === 'claim' ? 0 : 1]).toMatchObject({
          kind: first === 'claim' ? 'signed_in' : 'invalid',
        });
        expect(results[first === 'disable' ? 0 : 1]).toMatchObject({
          kind: 'disabled',
        });
        await status.restoreUserAccount({
          user: username,
          actorUsername: ACTOR,
          requestId: `req_${ulid()}`,
          occurredAt: NOW,
        });
        expect((await verifyRequest(url)).statusCode).toBe(204);
        expect(await sessionRows()).toEqual(
          first === 'claim' ? [{ revoked_at: NOW }] : [],
        );
      },
    );

    it('cancels the capability with Account closure and rolls back a dry run', async () => {
      const username = await registerAndVerify();
      const closure = new PostgresUserAccountClosureRepository(
        client,
        async () => ({ kind: 'released', disabledMemberships: 0 }),
      );
      const input = {
        user: username,
        actorUsername: ACTOR,
        requestId: `req_${ulid()}`,
        occurredAt: NOW,
        reason: 'subject_request' as const,
        dryRun: true,
      };
      await expect(closure.closeUserAccount(input)).resolves.toMatchObject({
        kind: 'would_close',
        revokedSessions: { verificationSignIns: 1 },
      });
      expect(
        await client.orm.public.EmailVerificationToken.where({})
          .select('signedInAt')
          .first(),
      ).toEqual({ signedInAt: null });
      await expect(
        closure.closeUserAccount({ ...input, dryRun: false }),
      ).resolves.toMatchObject({
        kind: 'closed',
        revokedSessions: { verificationSignIns: 1 },
      });
      expect(
        await client.orm.public.EmailVerificationToken.where({})
          .select('signedInAt')
          .first(),
      ).toEqual({ signedInAt: NOW });
      expect((await verifyRequest(url)).statusCode).toBe(400);
      expect(await sessionRows()).toEqual([]);
    });
  },
);
