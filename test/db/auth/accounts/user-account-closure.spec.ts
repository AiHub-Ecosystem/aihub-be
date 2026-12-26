import { createHash, randomBytes } from 'node:crypto';
import { unboundedUserAccessVerificationAdmission } from '@/modules/auth/testing/stubs/unbounded-user-access-verification-admission';
import type { ExecutionContext } from '@nestjs/common';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { AppError } from '@/common/errors/app-error';
import { httpStatusForErrorCode } from '@/common/errors/error-registry';

import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { PostgresPasswordResetTokenRepository } from '@/modules/auth/password-reset/infrastructure/postgres-password-reset-token.repository';
import { AuthIdentityConflictError } from '@/modules/auth/shared/application/auth-identity-conflict.error';
import { PostgresUserAccountClosureRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-closure.repository';
import { PostgresUserAccountStatusRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-status.repository';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import { PostgresUserAccessTokenRevocationRepository } from '@/modules/auth/user-access-tokens/infrastructure/postgres-user-access-token-revocation.repository';
import { PostgresRefreshSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-refresh-session.repository';
import { PostgresWebSessionRepository } from '@/modules/auth/web-sessions/infrastructure/postgres-web-session.repository';
import { UserAccessJwtGuard } from '@/modules/auth/web-sessions/presentation/guards/user-access-jwt.guard';
import { PostgresApiKeyRepository } from '@/modules/identity/api-keys/infrastructure/postgres-api-key.repository';
import { invalidateAllInvitations } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';

const NOW = new Date('2026-11-30T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const EMAIL = 'bob@example.test';

const emailOutbox: EmailOutboxPort = {
  withAdmission: async (_kind, op) => op(),
  reserveAuthenticationEmailRecipient: async () => true,
  queue: async () => 'edr_queued',
  withdraw: async () => undefined,
};

function executionContext(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ header: jest.fn() }),
    }),
  } as unknown as ExecutionContext;
}

function hash(): string {
  return createHash('sha256').update(randomBytes(32)).digest('hex');
}

let pool: Pool;
let client: PostgresAuthClient;
let closure: PostgresUserAccountClosureRepository;
let status: PostgresUserAccountStatusRepository;
let accounts: PostgresUserAccountRepository;
let refreshSessions: PostgresRefreshSessionRepository;
let revocations: PostgresUserAccessTokenRevocationRepository;

beforeAll(async () => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  closure = new PostgresUserAccountClosureRepository(
    client,
    releaseClosingAccountMemberships,
  );
  status = new PostgresUserAccountStatusRepository(
    client,
    invalidateAllInvitations,
  );
  accounts = new PostgresUserAccountRepository(client, emailOutbox);
  refreshSessions = new PostgresRefreshSessionRepository(client);
  revocations = new PostgresUserAccessTokenRevocationRepository(client);
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query(
    'TRUNCATE TABLE refresh_tokens, user_access_token_revocations CASCADE',
  );
});

async function account(
  username: string,
  status = 'active',
  email?: string,
): Promise<string> {
  const id = `usr_${ulid()}`;
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)`,
    [id, username, status, NOW],
  );
  if (email !== undefined) {
    await pool.query(
      `INSERT INTO auth_identities (
         id, user_account_id, provider, canonical_email, password_hash,
         created_at, updated_at
       ) VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
      [`auth_${ulid()}`, id, email, ARGON2ID_DUMMY_HASH, NOW],
    );
  }
  return id;
}

async function organization(
  id: string,
  status: 'active' | 'suspended' = 'active',
): Promise<void> {
  await pool.query(
    'INSERT INTO organizations (id, name, status) VALUES ($1, $2, $3)',
    [id, `${id} Ltd`, status],
  );
}

async function member(
  organizationId: string,
  userAccountId: string,
  role: 'owner' | 'admin' | 'member',
): Promise<void> {
  await pool.query(
    `INSERT INTO organization_members (
       organization_id, user_account_id, role, status, created_at, updated_at
     ) VALUES ($1, $2, $3, 'active', now(), now())`,
    [organizationId, userAccountId, role],
  );
}

function close(user: string, overrides: { dryRun?: boolean } = {}) {
  return closure.closeUserAccount({
    user,
    actorUsername: 'operator_alice',
    reason: 'subject_request',
    requestId: `req_${ulid()}`,
    occurredAt: NOW,
    dryRun: overrides.dryRun ?? false,
  });
}

async function rowCount(sql: string, values: unknown[]): Promise<number> {
  const result = await pool.query<{ count: string }>(sql, values);
  return Number(result.rows[0]?.count);
}

describe('Account closure against PostgreSQL (#650, ADR-0209, ADR-0210)', () => {
  it('closes an account: sessions, tokens, and an earlier JWT stop working, memberships end with audit, and the act is recorded', async () => {
    const operatorId = await account('operator_alice');
    const coOwnerId = await account('carol');
    const bobId = await account('bob', 'active', EMAIL);
    await pool.query(
      `INSERT INTO legal_acceptances (id, user_account_id, scope, document_kind, document_version, accepted_at)
       VALUES ($1, $2, 'account', 'terms_of_service', 'terms-1', $3)`,
      [`lac_${ulid()}`, bobId, NOW],
    );
    await organization('org_shared');
    await organization('org_suspended', 'suspended');
    await member('org_shared', bobId, 'owner');
    await member('org_shared', coOwnerId, 'owner');
    await member('org_suspended', bobId, 'member');
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, created_by)
       VALUES ('ak_bob', 'org_shared', sha256(convert_to('ak_bob', 'UTF8')), 'aihub_prod_x', 'bob key', $1)`,
      [bobId],
    );

    const refreshRaw = randomBytes(32).toString('base64url');
    const refreshHash = createHash('sha256')
      .update(refreshRaw, 'utf8')
      .digest('hex');
    const refreshId = `rft_${ulid()}`;
    const familyId = `rfs_${ulid()}`;
    await pool.query(
      `INSERT INTO refresh_tokens (id, family_id, user_account_id, token_hash, issued_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        refreshId,
        familyId,
        bobId,
        refreshHash,
        NOW,
        new Date(NOW.getTime() + 30 * DAY),
      ],
    );
    const webSessionHash = hash();
    await pool.query(
      `INSERT INTO web_sessions (id, user_account_id, token_hash, created_at, expires_at, last_renewed_at)
       VALUES ($1, $2, $3, $4, $5, $4)`,
      [
        `wbs_${ulid()}`,
        bobId,
        webSessionHash,
        NOW,
        new Date(NOW.getTime() + DAY),
      ],
    );
    const resetHash = hash();
    await pool.query(
      `INSERT INTO password_reset_tokens (id, user_account_id, token_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [`prt_${ulid()}`, bobId, resetHash, new Date(NOW.getTime() + DAY), NOW],
    );
    await pool.query(
      `INSERT INTO email_verification_tokens (id, user_account_id, token_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [`evt_${ulid()}`, bobId, hash(), new Date(NOW.getTime() + DAY), NOW],
    );
    const webSessions = new PostgresWebSessionRepository(client);
    const resets = new PostgresPasswordResetTokenRepository(
      client,
      emailOutbox,
    );
    const renewal = {
      tokenHash: webSessionHash,
      expiresAt: new Date(NOW.getTime() + 30 * DAY),
      renewedAt: new Date(NOW.getTime() + 2000),
      renewedAtBefore: new Date(NOW.getTime() + 2000),
    };

    const guard = new UserAccessJwtGuard(
      {
        verify: async () => ({
          userId: bobId,
          issuer: 'https://api.test.aihub.example.com',
          jti: 'jti_preclose',
          validUntil: new Date(NOW.getTime() + 900_000),
        }),
      },
      accounts,
      revocations,
      { mode: 'off', verifier: { verify: async () => undefined } },
      ALLOW_ALL_AUTH_RATE_LIMITER,
      unboundedUserAccessVerificationAdmission(),
    );
    const bearer = { headers: { authorization: 'Bearer compact.jwt.token' } };
    await expect(guard.canActivate(executionContext(bearer))).resolves.toBe(
      true,
    );

    const preview = await close('bob', { dryRun: true });
    expect(preview).toMatchObject({
      kind: 'would_close',
      disabledMemberships: 2,
    });
    await expect(
      rowCount(
        "SELECT count(*) FROM user_accounts WHERE id = $1 AND status = 'active'",
        [bobId],
      ),
    ).resolves.toBe(1);

    const result = await close('bob');

    expect(result).toEqual({
      kind: 'closed',
      userId: bobId,
      username: 'bob',
      revokedSessions: {
        refreshTokens: 1,
        webSessions: 1,
        verificationTokens: 1,
        passwordResetTokens: 1,
        verificationSignIns: 0,
      },
      disabledMemberships: 2,
    });
    await expect(
      rowCount(
        'SELECT count(*) FROM legal_acceptances WHERE user_account_id = $1',
        [bobId],
      ),
    ).resolves.toBe(1);
    const refusal = await guard.canActivate(executionContext(bearer)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(AppError);
    expect(
      refusal instanceof AppError ? httpStatusForErrorCode(refusal.code) : 0,
    ).toBe(401);
    await expect(webSessions.renewWebSession(renewal)).resolves.toBe(false);
    await expect(
      resets.checkPasswordResetToken({ tokenHash: resetHash, now: NOW }),
    ).resolves.not.toEqual({ kind: 'valid' });
    await expect(
      refreshSessions.rotateRefreshToken({
        tokenId: refreshId,
        tokenHash: refreshHash,
        successor: {
          id: `rft_${ulid()}`,
          familyId,
          raw: 'unused',
          hash: hash(),
          expiresAt: new Date(NOW.getTime() + 30 * DAY),
        },
        now: new Date(NOW.getTime() + 1000),
      }),
    ).resolves.toMatchObject({ kind: 'invalid' });
    await expect(
      rowCount(
        "SELECT count(*) FROM organization_members WHERE user_account_id = $1 AND status = 'active'",
        [bobId],
      ),
    ).resolves.toBe(0);

    const events = await pool.query<{
      organization_id: string;
      actor_user_account_id: string;
      actor_source: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT organization_id, actor_user_account_id, actor_source, detail
       FROM organization_audit_events
       WHERE action = 'membership.disabled' AND target_id = $1
       ORDER BY organization_id`,
      [bobId],
    );
    expect(events.rows).toEqual([
      {
        organization_id: 'org_shared',
        actor_user_account_id: operatorId,
        actor_source: 'self_declared_operator',
        detail: {
          role: 'owner',
          fromStatus: 'active',
          toStatus: 'disabled',
          cause: 'account_closure',
        },
      },
      {
        organization_id: 'org_suspended',
        actor_user_account_id: operatorId,
        actor_source: 'self_declared_operator',
        detail: {
          role: 'member',
          fromStatus: 'active',
          toStatus: 'disabled',
          cause: 'account_closure',
        },
      },
    ]);
    const statusAudits = await pool.query(
      `SELECT action, reason, actor_user_account_id
       FROM user_account_status_audits WHERE user_account_id = $1`,
      [bobId],
    );
    expect(statusAudits.rows).toEqual([
      {
        action: 'user_account.closed',
        reason: 'subject_request',
        actor_user_account_id: operatorId,
      },
    ]);
    // The key a closed member created still authenticates its Organization.
    const keyHash = createHash('sha256').update('ak_bob', 'utf8').digest('hex');
    await expect(
      new PostgresApiKeyRepository(client, client).findByHash(keyHash),
    ).resolves.toMatchObject({ status: 'active' });

    // Closing again records nothing new.
    await expect(close('bob')).resolves.toMatchObject({ kind: 'unchanged' });
    await expect(
      rowCount(
        'SELECT count(*) FROM user_account_status_audits WHERE user_account_id = $1',
        [bobId],
      ),
    ).resolves.toBe(1);

    // Neither half of the reversible containment pair reaches a closed account.
    await expect(
      status.disableUserAccount({
        user: 'bob',
        actorUsername: 'operator_alice',
        requestId: 'req_disable',
        occurredAt: NOW,
      }),
    ).resolves.toMatchObject({ kind: 'account_closed' });
    await expect(
      status.restoreUserAccount({
        user: 'bob',
        actorUsername: 'operator_alice',
        requestId: 'req_restore',
        occurredAt: NOW,
      }),
    ).resolves.toMatchObject({ kind: 'not_disabled', status: 'closed' });

    // The address stays held until erasure (#651).
    await expect(
      accounts.register({
        email: EMAIL,
        username: 'bob_again',
        passwordHash: ARGON2ID_DUMMY_HASH,
        tokenId: `evt_${ulid()}`,
        tokenHash: hash(),
        tokenExpiresAt: new Date(NOW.getTime() + DAY),
        now: NOW,
        requiresPassword: false,
      }),
    ).rejects.toBeInstanceOf(AuthIdentityConflictError);
  });

  it('refuses to close the only owner of an Organization, even a suspended one, and changes nothing', async () => {
    await account('operator_alice');
    const bobId = await account('bob');
    const memberId = await account('dave');
    await organization('org_suspended', 'suspended');
    await member('org_suspended', bobId, 'owner');
    await member('org_suspended', memberId, 'member');

    const result = await close('bob');

    expect(result).toEqual({
      kind: 'sole_owner',
      userId: bobId,
      username: 'bob',
      organizations: [{ id: 'org_suspended', name: 'org_suspended Ltd' }],
    });
    await expect(
      rowCount(
        "SELECT count(*) FROM user_accounts WHERE id = $1 AND status = 'active'",
        [bobId],
      ),
    ).resolves.toBe(1);
    await expect(
      rowCount(
        "SELECT count(*) FROM organization_members WHERE user_account_id = $1 AND status = 'active'",
        [bobId],
      ),
    ).resolves.toBe(1);
    await expect(
      rowCount('SELECT count(*) FROM organization_audit_events', []),
    ).resolves.toBe(0);
    await expect(
      rowCount('SELECT count(*) FROM user_account_status_audits', []),
    ).resolves.toBe(0);
  });

  it('refuses to restore an account still pending verification', async () => {
    await account('operator_alice');
    await account('erin', 'pending_verification');

    await expect(
      status.restoreUserAccount({
        user: 'erin',
        actorUsername: 'operator_alice',
        requestId: 'req_restore',
        occurredAt: NOW,
      }),
    ).resolves.toMatchObject({
      kind: 'not_disabled',
      status: 'pending_verification',
    });
  });

  it('refuses a closure reason the audit table does not know', async () => {
    const actorId = await account('operator_alice');
    const bobId = await account('bob');

    await expect(
      pool.query(
        `INSERT INTO user_account_status_audits
           (id, user_account_id, actor_user_account_id, actor_source, action, reason, request_id, occurred_at)
         VALUES ($1, $2, $3, 'self_declared_operator', 'user_account.closed', NULL, 'req', $4)`,
        [`uasa_${ulid().toUpperCase()}`, bobId, actorId, NOW],
      ),
    ).rejects.toThrow(/user_account_status_audits_check/);
  });
});
