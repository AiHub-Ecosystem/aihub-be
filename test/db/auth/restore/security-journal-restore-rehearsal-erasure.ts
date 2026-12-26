import { createHash, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { FakeAvatarStorage } from '../../../support/avatar/avatar.controller.spec-support';

import type { SecurityJournalErasureFactory } from '@/cli/commands/restore/security-journal-reapply-user-account-acts';
import { AppError } from '@/common/errors/app-error';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { Argon2PasswordHasher } from '@/modules/auth/local-credentials/infrastructure/argon2-password.hasher';
import { authenticateCredentials } from '@/modules/auth/local-credentials/public/credential-check';
import {
  createUserAccountErasure,
  createUserAccountErasureStatusReader,
} from '@/modules/auth/public/user-account-status';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import { createOperatorAvatarErasure } from '@/modules/avatar/public/avatar-erasure';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';
import { PostgresOrganizationMembershipRepository } from '@/modules/identity/membership/infrastructure/postgres-organization-membership.repository';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';

import type {
  LiveContext,
  RehearsalGroup,
  RestoredContext,
} from './security-journal-restore-rehearsal.fixture';

const password = 'rehearsal-closure-password';
const emailKeyring = {
  currentKeyId: 'rehearsal',
  keys: { rehearsal: Buffer.alloc(32, 0x45).toString('base64') },
};
const cipher = createEmailPayloadCipher(emailKeyring);
const digest = () => {
  const value = createHash('sha256').update(randomBytes(32)).digest('hex');
  state.tokenHashes.push(value);
  return value;
};
const state: {
  account: {
    id: string;
    username: string;
    email: string;
    passwordHash: string;
    avatarId: string;
    objectKey: string;
  };
  untouchedAccount: {
    id: string;
    username: string;
    email: string;
    passwordHash: string;
  };
  organizationId: string;
  ownerChainOrganizationId: string;
  nettingChainOrganizationId: string;
  nettingChainAccounts: Array<{ id: string; username: string }>;
  endUserId: string;
  otherEndUserId: string;
  operationId: string;
  entryIds: Record<string, string>;
  avatarStorage: FakeAvatarStorage;
  tokenHashes: string[];
} = {
  account: {
    id: '',
    username: '',
    email: '',
    passwordHash: '',
    avatarId: '',
    objectKey: '',
  },
  untouchedAccount: { id: '', username: '', email: '', passwordHash: '' },
  organizationId: '',
  ownerChainOrganizationId: '',
  nettingChainOrganizationId: '',
  nettingChainAccounts: [],
  endUserId: '',
  otherEndUserId: '',
  operationId: '',
  entryIds: {},
  avatarStorage: new FakeAvatarStorage(),
  tokenHashes: [],
};

async function signIn(
  restored: RestoredContext,
  subject: Pick<typeof state.account, 'email'> = state.account,
): Promise<boolean | string> {
  try {
    const users = new PostgresUserAccountRepository(
      restored.runtime,
      UNUSED_EMAIL_OUTBOX,
    );
    await authenticateCredentials(
      {
        userAccounts: users,
        passwordHasher: new Argon2PasswordHasher(),
        rateLimiter: {
          check: async () => ({ allowed: true, count: 0 }),
          consume: async () => ({ allowed: true }),
        },
      },
      { email: subject.email, password },
      '203.0.113.10',
    );
    return true;
  } catch (error) {
    if (error instanceof AppError) return error.code;
    throw error;
  }
}

async function observe(
  restored: RestoredContext,
): Promise<Record<string, unknown>> {
  const account = await restored.runtime.userAccount.findUnique({
    where: { id: state.account.id },
    select: { username: true, status: true },
  });
  const accountWorkflow =
    await restored.runtime.userAccountErasureWorkflow.findFirst({
      where: { userAccountId: state.account.id },
      select: { status: true },
    });
  const endUsers = new PostgresEndUserErasureRepository(restored.runtime);
  const endUserWorkflow = await restored.database.pool.query<{
    operation_id: string;
    end_user_id: string;
    status: string;
  }>(
    `SELECT operation_id, end_user_id, status FROM end_user_erasure_workflows WHERE operation_id = $1`,
    [state.operationId],
  );
  return {
    entryIds: state.entryIds,
    organizationId: state.organizationId,
    ownerChain: (
      await restored.database.pool.query<{
        organization_id: string;
        user_account_id: string;
        role: string;
        status: string;
      }>(
        `SELECT organization_id, user_account_id, role, status FROM organization_members
       WHERE organization_id = $1`,
        [state.ownerChainOrganizationId],
      )
    ).rows,
    ownerChainOrganizationId: state.ownerChainOrganizationId,
    nettingChainOrganizationId: state.nettingChainOrganizationId,
    nettingChainAccounts: state.nettingChainAccounts,
    nettingChain: (
      await restored.database.pool.query<{
        organization_id: string;
        user_account_id: string;
        role: string;
        status: string;
      }>(
        `SELECT organization_id, user_account_id, role, status FROM organization_members
       WHERE organization_id = $1`,
        [state.nettingChainOrganizationId],
      )
    ).rows,
    closedUserId: state.account.id,
    originalUsername: state.account.username,
    originalEmail: state.account.email,
    avatarObjectKey: state.account.objectKey,
    closedAccount: {
      signIn: await signIn(restored),
      account,
      workflow: accountWorkflow?.status ?? null,
    },
    untouchedAccountSignIn: await signIn(restored, state.untouchedAccount),
    avatarDeletes: state.avatarStorage.deleted,
    avatarStillPresent: state.avatarStorage.objects.has(
      state.account.objectKey,
    ),
    endUserId: state.endUserId,
    operationId: state.operationId,
    endUserWorkflow: endUserWorkflow.rows[0] ?? null,
    endUser: {
      fenced: await endUsers.isFenced({
        organizationId: state.organizationId,
        endUserId: state.endUserId,
      }),
      otherFenced: await endUsers.isFenced({
        organizationId: state.organizationId,
        endUserId: state.otherEndUserId,
      }),
    },
  };
}

async function idFor(
  live: LiveContext,
  act: string,
  userAccountId: string | null,
  organizationId?: string,
): Promise<string> {
  const result = await live.database.pool.query<{ id: string }>(
    `SELECT id FROM security_journal WHERE act = $1 AND user_account_id IS NOT DISTINCT FROM $2
       AND ($3::text IS NULL OR organization_id = $3)`,
    [act, userAccountId, organizationId ?? null],
  );
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error(`missing rehearsal journal act ${act}`);
  return id;
}

const erasureFactory: SecurityJournalErasureFactory = async ({ client }) => {
  const repository = createUserAccountErasure(
    client,
    () => emailKeyring,
    {
      lockInvitationRecipient,
      findInvitationCredentials,
      redactAccountAudit,
      eraseAccountInvitations,
    },
    async (userId) =>
      await createOperatorAvatarErasure(client, state.avatarStorage).erase(
        userId,
      ),
  );
  return {
    repository,
    statusReader: createUserAccountErasureStatusReader(client),
    closeStorage: async () => undefined,
  };
};

export const erasureRehearsalGroup: RehearsalGroup = {
  erasureFactory,
  async seed(live) {
    if (
      live.environment['AIHUB_RUNTIME_DATABASE_SCOPE'] !== 'production' ||
      live.environment['SEAWEEDFS_USER_ASSET_BUCKET'] !== 'aihub-user-assets' ||
      live.environment['EMAIL_OUTBOX_CURRENT_KEY_ID'] !== 'rehearsal'
    )
      throw new Error('rehearsal erasure environment is incomplete');
    state.organizationId = `org_${ulid().toLowerCase()}`;
    state.ownerChainOrganizationId = `org_${ulid().toLowerCase()}`;
    state.nettingChainOrganizationId = `org_${ulid().toLowerCase()}`;
    state.nettingChainAccounts = Array.from({ length: 3 }, () => ({
      id: `usr_${ulid()}`,
      username: `rh_${ulid().slice(-20).toLowerCase()}`,
    }));
    state.account.id = `usr_${ulid()}`;
    state.account.username = `rh_${ulid().slice(-20).toLowerCase()}`;
    state.account.email = `rh_${ulid().slice(-16).toLowerCase()}@example.test`;
    state.untouchedAccount.id = `usr_${ulid()}`;
    state.untouchedAccount.username = `rh_${ulid().slice(-20).toLowerCase()}`;
    state.untouchedAccount.email = `rh_${ulid().slice(-16).toLowerCase()}@example.test`;
    state.account.passwordHash = await new Argon2PasswordHasher().hash(
      password,
    );
    state.untouchedAccount.passwordHash = await new Argon2PasswordHasher().hash(
      password,
    );
    state.account.avatarId = `ava_${ulid()}`;
    state.account.objectKey = `users/${state.account.id}/avatar/${state.account.avatarId}/original`;
    state.avatarStorage.objects.clear();
    state.avatarStorage.deleted.length = 0;
    state.avatarStorage.objects.set(state.account.objectKey, {
      contentType: 'image/png',
      byteSize: 128,
      lastModified: new Date('2026-12-20T08:00:00.000Z'),
    });
    state.endUserId = `customer-${ulid().toLowerCase()}`;
    state.otherEndUserId = `customer-${ulid().toLowerCase()}`;
    const now = new Date('2026-12-20T08:00:00.000Z');
    await live.database.pool.query(
      `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
       VALUES ($1, 'Rehearsal erasure organization', 'active', ARRAY[]::text[], 60, 5, 100, false, $2, $2)`,
      [state.organizationId, now],
    );
    await live.database.pool.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', $3, $3), ($4, $5, 'active', $3, $3)`,
      [
        state.account.id,
        state.account.username,
        now,
        state.untouchedAccount.id,
        state.untouchedAccount.username,
      ],
    );
    await live.database.pool.query(
      `INSERT INTO organization_members (organization_id, user_account_id, role, status) VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active')`,
      [state.organizationId, live.actorId, state.account.id],
    );
    await live.database.pool.query(
      `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
       VALUES ($1, 'Rehearsal owner-order organization', 'active', ARRAY[]::text[], 60, 5, 100, false, $2, $2)`,
      [state.ownerChainOrganizationId, now],
    );
    await live.database.pool.query(
      `INSERT INTO organizations (id, name, status, entitlements, rate_limit_rpm, max_concurrent, monthly_request_quota, hard_stop_on_quota, created_at, updated_at)
       VALUES ($1, 'Rehearsal netting-order organization', 'active', ARRAY[]::text[], 60, 5, 100, false, $2, $2)`,
      [state.nettingChainOrganizationId, now],
    );
    await live.database.pool.query(
      `INSERT INTO organization_members (organization_id, user_account_id, role, status) VALUES ($1, $2, 'member', 'active'), ($1, $3, 'owner', 'active')`,
      [state.ownerChainOrganizationId, live.actorId, state.account.id],
    );
    await live.database.pool.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', $7, $7), ($3, $4, 'active', $7, $7), ($5, $6, 'active', $7, $7)`,
      [
        state.nettingChainAccounts[0]?.id,
        state.nettingChainAccounts[0]?.username,
        state.nettingChainAccounts[1]?.id,
        state.nettingChainAccounts[1]?.username,
        state.nettingChainAccounts[2]?.id,
        state.nettingChainAccounts[2]?.username,
        now,
      ],
    );
    await live.database.pool.query(
      `INSERT INTO organization_members (organization_id, user_account_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active'), ($1, $4, 'member', 'active')`,
      [
        state.nettingChainOrganizationId,
        state.nettingChainAccounts[0]?.id,
        state.nettingChainAccounts[1]?.id,
        state.nettingChainAccounts[2]?.id,
      ],
    );
    await live.database.pool.query(
      `INSERT INTO auth_identities (id, user_account_id, provider, canonical_email, password_hash, created_at, updated_at) VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
      [
        `auth_${ulid()}`,
        state.account.id,
        state.account.email,
        state.account.passwordHash,
        now,
      ],
    );
    await live.database.pool.query(
      `INSERT INTO auth_identities (id, user_account_id, provider, canonical_email, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'password', $3, $4, $5, $5)`,
      [
        `auth_${ulid()}`,
        state.untouchedAccount.id,
        state.untouchedAccount.email,
        state.untouchedAccount.passwordHash,
        now,
      ],
    );
    await live.database.pool.query(
      `INSERT INTO user_mfa_factors (factor_id, user_account_id, secret_key_id, secret_ciphertext, status, created_at, updated_at)
       VALUES ($1, $2, 'rehearsal', 'sealed-test-secret', 'enabled', $3, $3)`,
      [`mfa_${ulid()}`, state.untouchedAccount.id, now],
    );
    await live.database.pool.query(
      `INSERT INTO user_avatars (id, user_account_id, object_key, content_type, byte_size, accepted_at) VALUES ($1, $2, $3, 'image/png', 128, $4)`,
      [state.account.avatarId, state.account.id, state.account.objectKey, now],
    );
    await live.database.pool.query(
      `INSERT INTO user_avatar_audits (id, user_account_id, actor_source, action, asset_id, request_id, occurred_at)
       VALUES ($1, $2, 'authenticated_user', 'avatar.set', $3, $4, $5)`,
      [
        `uaa_${ulid()}`,
        state.account.id,
        state.account.avatarId,
        `req_${ulid()}`,
        now,
      ],
    );
    await live.database.pool.query(
      `INSERT INTO user_avatar_upload_grants (id, user_account_id, object_key, status, created_at, expires_at)
       VALUES ($1, $2, $3, 'open', $4, $5)`,
      [
        state.account.avatarId,
        state.account.id,
        state.account.objectKey,
        now,
        new Date(now.getTime() + 60_000),
      ],
    );
    await live.database.pool.query(
      `INSERT INTO user_mfa_factors (factor_id, user_account_id, secret_key_id, secret_ciphertext, status, created_at, updated_at)
       VALUES ($1, $2, 'rehearsal', 'sealed-test-secret', 'enabled', $3, $3)`,
      [`mfa_${ulid()}`, state.account.id, now],
    );
    await live.database.pool.query(
      `INSERT INTO user_mfa_recovery_codes (user_account_id, code_hash, created_at, consumed_at) VALUES ($1, $2, $3, NULL)`,
      [state.account.id, digest(), now],
    );
    await live.database.pool.query(
      `INSERT INTO web_sessions (id, user_account_id, token_hash, created_at, expires_at, last_renewed_at)
       VALUES ($1, $2, $3, $4, $5, $4)`,
      [
        `wbs_${ulid()}`,
        state.account.id,
        digest(),
        now,
        new Date(now.getTime() + 86_400_000),
      ],
    );
    await live.database.pool.query(
      `INSERT INTO refresh_tokens (id, family_id, user_account_id, token_hash, issued_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        `rft_${ulid()}`,
        `rfs_${ulid()}`,
        state.account.id,
        digest(),
        now,
        new Date(now.getTime() + 86_400_000),
      ],
    );
    await live.database.pool.query(
      `INSERT INTO email_verification_tokens (id, user_account_id, token_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        `evt_${ulid()}`,
        state.account.id,
        digest(),
        new Date(now.getTime() + 86_400_000),
        now,
      ],
    );
    const resetTokenId = `prt_${ulid()}`;
    await live.database.pool.query(
      `INSERT INTO password_reset_tokens (id, user_account_id, token_hash, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        resetTokenId,
        state.account.id,
        digest(),
        new Date(now.getTime() + 86_400_000),
        now,
      ],
    );
    const emailId = `edr_${ulid()}`;
    await live.database.pool.query(
      `INSERT INTO email_delivery_requests (id, kind, payload_ciphertext, created_at, user_account_id, credential_id)
       VALUES ($1, 'password_reset_email', $2, $3, $4, $5)`,
      [
        emailId,
        cipher.encrypt(
          JSON.stringify({
            email: state.account.email,
            token: 'opaque-token',
            expiresAt: new Date(now.getTime() + 3600000).toISOString(),
          }),
          { id: emailId, kind: 'password_reset_email' },
        ),
        now,
        state.account.id,
        resetTokenId,
      ],
    );
  },
  async perform(live) {
    const membership = new PostgresOrganizationMembershipRepository(
      live.identity,
    );
    await membership.transfer({
      context: createRequestContext({
        requestId: `req_${ulid()}`,
        receivedAt: new Date('2026-12-20T09:00:30Z'),
        deadlineMs: 5_000,
        organizationId: state.ownerChainOrganizationId,
        userId: state.account.id,
        scopes: [],
      }),
      userId: state.account.id,
      organizationId: state.ownerChainOrganizationId,
      username: live.actor,
    });
    const [chainA, chainB, chainC] = state.nettingChainAccounts;
    if (chainA === undefined || chainB === undefined || chainC === undefined)
      throw new Error('netting chain accounts are missing');
    const chainContext = (userId: string, time: string) =>
      createRequestContext({
        requestId: `req_${ulid()}`,
        receivedAt: new Date(time),
        deadlineMs: 5_000,
        organizationId: state.nettingChainOrganizationId,
        userId,
        scopes: [],
      });
    await membership.transfer({
      context: chainContext(chainA.id, '2026-12-20T09:02:00.000Z'),
      userId: chainA.id,
      organizationId: state.nettingChainOrganizationId,
      username: chainB.username,
    });
    await membership.disable({
      context: chainContext(chainB.id, '2026-12-20T09:03:00.000Z'),
      userId: chainA.id,
      organizationId: state.nettingChainOrganizationId,
      username: chainA.username,
    });
    await membership.transfer({
      context: chainContext(chainB.id, '2026-12-20T09:04:00.000Z'),
      userId: chainB.id,
      organizationId: state.nettingChainOrganizationId,
      username: chainC.username,
    });
    const { createOperatorUserAccountClosureRepository } = await import(
      '@/modules/auth/public/user-account-status'
    );
    const prisma = createFixturePrismaClient(live.database.connectionString);
    try {
      const closed = await createOperatorUserAccountClosureRepository(
        prisma,
        releaseClosingAccountMemberships,
      ).closeUserAccount({
        user: state.account.id,
        actorUsername: live.actor,
        reason: 'operator_decision',
        requestId: `restore_${ulid()}`,
        occurredAt: new Date('2026-12-20T09:01:00.000Z'),
        dryRun: false,
      });
      if (closed.kind !== 'closed' && closed.kind !== 'unchanged')
        throw new Error('rehearsal closure was refused');
      const started = await new PostgresEndUserErasureRepository(prisma).start({
        organizationId: state.organizationId,
        endUserId: state.endUserId,
        reason: 'rehearsal',
        requestedBy: live.actor,
      });
      state.operationId = started.operationId;
    } finally {
      await prisma.close();
    }
    state.entryIds['closed'] = await idFor(
      live,
      'user.closed',
      state.account.id,
    );
    state.entryIds['endUser'] = await idFor(
      live,
      'customer_end_user.erasure_started',
      null,
      state.organizationId,
    );
    state.entryIds['ownerTransfer'] = await idFor(
      live,
      'membership.ownership_transferred',
      null,
      state.ownerChainOrganizationId,
    );
    const chainEntries = await live.database.pool.query<{
      id: string;
      act: string;
      user_account_id: string | null;
      state: Record<string, unknown>;
    }>(
      `SELECT id, act, user_account_id, state FROM security_journal
       WHERE organization_id = $1 AND act IN ('membership.ownership_transferred', 'membership.removed')
       ORDER BY recorded_at`,
      [state.nettingChainOrganizationId],
    );
    const transferToB = chainEntries.rows.find(
      (row) =>
        row.act === 'membership.ownership_transferred' &&
        row.state['previousOwnerId'] === chainA.id &&
        row.state['newOwnerId'] === chainB.id,
    );
    const removeA = chainEntries.rows.find(
      (row) =>
        row.act === 'membership.removed' && row.user_account_id === chainA.id,
    );
    const transferToC = chainEntries.rows.find(
      (row) =>
        row.act === 'membership.ownership_transferred' &&
        row.state['previousOwnerId'] === chainB.id &&
        row.state['newOwnerId'] === chainC.id,
    );
    if (
      transferToB === undefined ||
      removeA === undefined ||
      transferToC === undefined
    )
      throw new Error('netting chain entries are missing');
    state.entryIds['netTransferToB'] = transferToB.id;
    state.entryIds['netRemoveA'] = removeA.id;
    state.entryIds['netTransferToC'] = transferToC.id;
  },
  observe,
  sensitiveValues: () => [
    state.account.username,
    state.account.email,
    password,
    state.account.passwordHash,
    state.untouchedAccount.username,
    state.untouchedAccount.email,
    state.untouchedAccount.passwordHash,
    ...state.nettingChainAccounts.map(({ username }) => username),
    state.endUserId,
    state.otherEndUserId,
    state.account.objectKey,
    'opaque-token',
    'sealed-test-secret',
    'rehearsal-access',
    'rehearsal-storage-secret',
    emailKeyring.keys.rehearsal,
    ...state.tokenHashes,
  ],
};
