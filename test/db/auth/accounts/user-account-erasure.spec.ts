import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import type { CloseOwnAccountTransactionInput } from '@/modules/auth/accounts/application/close-own-account.port';
import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { createOperatorEmailOutbox } from '@/modules/auth/public/email-outbox';
import {
  createOperatorUserAccountClosureRepository,
  createUserAccountErasure,
} from '@/modules/auth/public/user-account-status';
import { PostgresUserAccountClosureRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-closure.repository';
import { PostgresUserAccountErasureRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-erasure.repository';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import { PostgresOrganizationInvitationCreateRepository } from '@/modules/identity/invitations/infrastructure/postgres-organization-invitation-create.repository';
import { PostgresOrganizationInvitationRevokeRepository } from '@/modules/identity/invitations/infrastructure/postgres-organization-invitation-revoke.repository';
import { releaseClosingAccountMemberships } from '@/modules/identity/membership/infrastructure/postgres-account-closure-memberships';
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
  withAuthDatabaseClock,
} from '../postgres-auth.client';

import {
  type PostgresJsonValue,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
const EMAIL = 'alice@example.test';
const USERNAME = 'alice';
const ORGANIZATION_ID = 'org_erasure';
const secrets = {
  currentKeyId: 'test',
  keys: { test: Buffer.alloc(32, 1).toString('base64') },
};
const cipher = createEmailPayloadCipher(secrets);

let pool: Pool;
let client: PostgresAuthClient;

beforeAll(() => {
  pool = createTestPool();
  client = withAuthDatabaseClock(
    createPostgresAuthClient(testDatabaseUrl()),
    () => new Date(),
  );
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
});

async function account(
  status: 'active' | 'closed',
  username = USERNAME,
  email = EMAIL,
) {
  const userAccountId = `usr_${ulid()}`;
  await client.orm.public.UserAccount.create({
    id: userAccountId,
    status,
    username,
    createdAt: new Date(),
    updatedAt: new Date(),
    authIdentities: (nested) =>
      nested.create({
        id: `auth_${ulid()}`,
        provider: 'password',
        canonicalEmail: email,
        passwordHash: ARGON2ID_DUMMY_HASH,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
  });
  return userAccountId;
}

it('journals one new User Account erasure start across repeated calls', async () => {
  const userAccountId = await account('closed');
  const repository = new PostgresUserAccountErasureRepository(
    client,
    async () => ({ status: 'already absent' as const }),
    {} as never,
  );

  await repository.beginWorkflow(userAccountId);
  await repository.beginWorkflow(userAccountId);

  const rows = await queryRawRows<{
    id: string;
    act: string;
    organization_id: string | null;
    user_account_id: string | null;
    state: PostgresJsonValue;
  }>(
    client,
    `SELECT id, act, organization_id, user_account_id, state
     FROM security_journal
     WHERE user_account_id = $1`,
    [userAccountId],
    {
      id: 'pg/text@1',
      act: 'pg/text@1',
      organization_id: { codecId: 'pg/text@1', nullable: true },
      user_account_id: { codecId: 'pg/text@1', nullable: true },
      state: 'pg/jsonb@1',
    },
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.id).toMatch(/^sj_/);
  expect(rows[0]).toMatchObject({
    act: 'user.erasure_started',
    organization_id: null,
    user_account_id: userAccountId,
    state: {},
  });
});

async function selfClosureInput(
  userId: string,
): Promise<CloseOwnAccountTransactionInput> {
  const now = new Date();
  const sessionId = `wbs_${ulid()}`;
  const proofKeyJkt = 'a'.repeat(43);
  await client.orm.public.WebSession.create({
    id: sessionId,
    userAccountId: userId,
    tokenHash: tokenHash(),
    proofKeyJkt,
    createdAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    lastRenewedAt: now,
  });
  return {
    userId,
    sessionId,
    proofKeyJkt,
    passwordHash: ARGON2ID_DUMMY_HASH,
    requestId: `req_${ulid()}`,
    now: () => now,
  };
}

describe('Self-closure transaction', () => {
  it('closes only once, revokes every session and keeps one encrypted receipt through erasure', async () => {
    const userId = await account('active');
    const input = await selfClosureInput(userId);
    await selfClosureInput(userId);
    const now = input.now();
    await client.orm.public.RefreshToken.create({
      id: `rft_${ulid()}`,
      familyId: `rfs_${ulid()}`,
      userAccountId: userId,
      tokenHash: tokenHash(),
      issuedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    const closure = new PostgresUserAccountClosureRepository(
      client,
      releaseClosingAccountMemberships,
    );
    const outbox = createOperatorEmailOutbox(client, secrets);

    await expect(closure.hasLiveSession(input, now)).resolves.toBe(true);
    const outcomes = await Promise.all([
      closure.closeOwnAccount(input, outbox),
      closure.closeOwnAccount({ ...input, requestId: `req_${ulid()}` }, outbox),
    ]);

    expect(outcomes.map(({ kind }) => kind).sort()).toEqual([
      'closed',
      'invalid_session',
    ]);
    await expect(closure.hasLiveSession(input, now)).resolves.toBe(false);
    await expect(
      client.orm.public.WebSession.where({
        userAccountId: userId,
        revokedAt: null,
      })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count),
    ).resolves.toBe(0);
    await expect(
      client.orm.public.RefreshToken.where({
        userAccountId: userId,
        revokedAt: null,
      })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count),
    ).resolves.toBe(0);
    await expect(
      client.orm.public.UserAccountStatusAudit.where({
        userAccountId: userId,
      }).all(),
    ).resolves.toMatchObject([
      {
        action: 'user_account.closed',
        actorSource: 'authenticated_user',
        actorUserAccountId: userId,
        reason: 'subject_request',
      },
    ]);
    await expect(erase(userId)).resolves.toMatchObject({ kind: 'erased' });
    await expect(
      client.orm.public.AuthIdentity.where({ userAccountId: userId })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count),
    ).resolves.toBe(0);

    const kind = 'account_closure_confirmation_email';
    const requests = await client.orm.public.EmailDeliveryRequest.where((f) =>
      f.kind.eq(kind),
    ).all();
    expect(requests).toHaveLength(1);
    const receipt = requests[0];
    if (receipt?.payloadCiphertext == null)
      throw new Error('closure confirmation has no payload');
    expect(receipt.status).toBe('queued');
    expect(
      cipher.decrypt(receipt.payloadCiphertext, { id: receipt.id, kind }),
    ).toBe(JSON.stringify({ email: EMAIL }));
  });

  it.each(['recovery', 'totp'] as const)(
    'preserves %s proof on sole-owner refusal and when enqueue fails',
    async (kind) => {
      const userId = await account('active');
      const input = await selfClosureInput(userId);
      const now = input.now();
      const codeHash = tokenHash();
      const factorId = `mfa_${ulid()}`;
      await client.orm.public.UserMfaFactor.create({
        userAccountId: userId,
        factorId,
        status: 'enabled',
        secretKeyId: 'test-key',
        secretCiphertext: 'ciphertext',
        createdAt: now,
        updatedAt: now,
      });
      await client.orm.public.UserMfaRecoveryCode.create({
        userAccountId: userId,
        codeHash,
        createdAt: now,
      });
      await client.orm.public.Organization.create({
        id: ORGANIZATION_ID,
        name: 'Suspended Organization',
        status: 'suspended',
      });
      await client.orm.public.OrganizationMembership.create({
        organizationId: ORGANIZATION_ID,
        userAccountId: userId,
        role: 'owner',
      });
      const closure = new PostgresUserAccountClosureRepository(
        client,
        releaseClosingAccountMemberships,
      );
      const outbox = createOperatorEmailOutbox(client, secrets);
      const withProof = {
        ...input,
        mfaProof:
          kind === 'recovery'
            ? { kind, codeHash }
            : { kind, factorId, step: Math.floor(now.getTime() / 30_000) },
      } as const;

      await expect(closure.closeOwnAccount(withProof, outbox)).resolves.toEqual(
        {
          kind: 'sole_owner',
          organizations: [
            { id: ORGANIZATION_ID, name: 'Suspended Organization' },
          ],
        },
      );
      await expect(
        client.orm.public.UserMfaRecoveryCode.where({
          userAccountId: userId,
          consumedAt: null,
        })
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
      ).resolves.toBe(1);

      const otherId = `usr_${ulid()}`;
      await client.orm.public.UserAccount.create({
        id: otherId,
        username: 'other_owner',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      });
      await client.orm.public.OrganizationMembership.create({
        organizationId: ORGANIZATION_ID,
        userAccountId: otherId,
        role: 'owner',
      });
      await expect(
        closure.closeOwnAccount(withProof, {
          ...outbox,
          queue: async () => {
            throw new Error('outbox unavailable');
          },
        }),
      ).rejects.toThrow('outbox unavailable');
      await expect(
        client.orm.public.UserAccount.where({ id: userId }).first(),
      ).resolves.toMatchObject({ status: 'active' });
      await expect(
        client.orm.public.WebSession.where({ id: input.sessionId }).first(),
      ).resolves.toMatchObject({ revokedAt: null });
      await expect(
        client.orm.public.OrganizationMembership.where({
          userAccountId: userId,
          status: 'active',
        })
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
      ).resolves.toBe(1);
      await expect(
        client.orm.public.UserAccountStatusAudit.where({
          userAccountId: userId,
        })
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
      ).resolves.toBe(0);
      await expect(
        client.orm.public.UserMfaRecoveryCode.where({
          userAccountId: userId,
          consumedAt: null,
        })
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
      ).resolves.toBe(1);
      await expect(closure.closeOwnAccount(withProof, outbox)).resolves.toEqual(
        { kind: 'closed' },
      );
    },
  );
});

function erase(
  userAccountId: string,
  keyring: EmailOutboxRuntimeSecrets = secrets,
  eraseAvatar: () => Promise<
    'erased' | 'already absent' | 'failed'
  > = async () => 'already absent',
  redactAudit = redactAccountAudit,
) {
  return createUserAccountErasure(
    client,
    () => keyring,
    {
      lockInvitationRecipient,
      findInvitationCredentials,
      redactAccountAudit: redactAudit,
      eraseAccountInvitations,
    },
    eraseAvatar,
  ).erase(userAccountId);
}

it('persists one durable erasure operation and its per-store evidence', async () => {
  const userAccountId = await account('closed');
  let avatarErasureCalls = 0;

  await expect(
    erase(userAccountId, secrets, async () => {
      avatarErasureCalls += 1;
      return 'already absent';
    }),
  ).resolves.toMatchObject({ kind: 'erased' });

  const workflows = await queryRawRows<{
    operation_id: string;
    status: string;
  }>(
    client,
    'SELECT operation_id, status\n    FROM user_account_erasure_workflows\n    WHERE user_account_id = $1',
    [userAccountId],
    { operation_id: 'pg/text@1', status: 'pg/text@1' },
  );
  expect(workflows).toHaveLength(1);
  expect(workflows[0]?.status).toBe('completed');

  const steps = await queryRawRows<{
    step_name: string;
    status: string;
    attempts: number;
  }>(
    client,
    'SELECT step_name, status, attempts\n    FROM user_account_erasure_steps\n    WHERE operation_id = $1\n    ORDER BY step_name',
    [workflows[0]!.operation_id],
    { step_name: 'pg/text@1', status: 'pg/text@1', attempts: 'pg/int4@1' },
  );
  expect(steps.map(({ step_name }) => step_name)).toEqual(
    expect.arrayContaining([
      'avatar',
      'user_mfa_factors',
      'user_mfa_recovery_codes',
      'refresh_tokens',
      'web_sessions',
      'email_verification_tokens',
      'password_reset_tokens',
      'email_delivery_requests',
      'organization_audit_labels',
      'organization_invitations',
      'auth_identities',
      'user_accounts',
    ]),
  );
  expect(
    steps.every(
      ({ status, attempts }) => status === 'completed' && attempts === 1,
    ),
  ).toBe(true);

  await expect(
    erase(userAccountId, secrets, async () => {
      avatarErasureCalls += 1;
      return 'already absent';
    }),
  ).resolves.toMatchObject({ kind: 'erased' });
  expect(avatarErasureCalls).toBe(1);
  await expect(
    queryRawRows<{ operation_id: string; status: string }>(
      client,
      '\n      SELECT operation_id, status\n      FROM user_account_erasure_workflows\n      WHERE user_account_id = $1',
      [userAccountId],
      { operation_id: 'pg/text@1', status: 'pg/text@1' },
    ),
  ).resolves.toEqual(workflows);
  await expect(
    queryRawRows<{ step_name: string; status: string; attempts: number }>(
      client,
      '\n      SELECT step_name, status, attempts\n      FROM user_account_erasure_steps\n      WHERE operation_id = $1\n      ORDER BY step_name',
      [workflows[0]!.operation_id],
      { step_name: 'pg/text@1', status: 'pg/text@1', attempts: 'pg/int4@1' },
    ),
  ).resolves.toEqual(steps);
});

it('fences an expired Avatar claim from recording over its replacement', async () => {
  const userAccountId = await account('closed');
  const repository = new PostgresUserAccountErasureRepository(
    client,
    async () => ({ status: 'already absent' as const }),
    {
      lockInvitationRecipient,
      findInvitationCredentials,
      redactAccountAudit,
      eraseAccountInvitations,
    },
  );
  await repository.beginWorkflow(userAccountId);
  const first = await repository.claimStep(userAccountId, 'avatar');
  expect(first.kind).toBe('claimed');
  if (first.kind !== 'claimed') throw new Error('Avatar step was not claimed');
  await repository.finalizeWorkflow(userAccountId);
  await expect(
    client.orm.public.UserAccountErasureWorkflow.where((f) =>
      f.userAccountId.eq(userAccountId),
    ).first(),
  ).resolves.toMatchObject({ status: 'in_progress' });

  const workflow = await client.orm.public.UserAccountErasureWorkflow.where(
    (f) => f.userAccountId.eq(userAccountId),
  ).firstOrThrow();
  await client.orm.public.UserAccountErasureWorkflowStep.where({
    operationId: workflow.operationId,
    stepName: 'avatar',
  }).updateAndCount({ leaseExpiresAt: new Date(Date.now() - 1_000) });

  const replacement = await repository.claimStep(userAccountId, 'avatar');
  expect(replacement.kind).toBe('claimed');
  if (replacement.kind !== 'claimed')
    throw new Error('Expired Avatar step was not reclaimed');

  await expect(
    repository.recordStep(userAccountId, 'avatar', first.claimToken, 'erased'),
  ).resolves.toBe(false);
  await expect(
    repository.recordStep(
      userAccountId,
      'avatar',
      replacement.claimToken,
      'already absent',
    ),
  ).resolves.toBe(true);
  await repository.finalizeWorkflow(userAccountId);

  const completed = await client.orm.public.UserAccountErasureWorkflow.where({
    userAccountId,
  }).firstOrThrow();
  const completedSteps =
    await client.orm.public.UserAccountErasureWorkflowStep.where({
      operationId: completed.operationId,
    }).all();
  expect(
    completedSteps.find(({ stepName }) => stepName === 'avatar'),
  ).toMatchObject({
    status: 'completed',
    attempts: 2,
    claimToken: 2n,
    completionEvidence: { status: 'already absent' },
  });
});

async function owner() {
  const id = `usr_${ulid()}`;
  const now = new Date();
  await client.orm.public.UserAccount.create({
    id,
    status: 'active',
    username: 'operator_bob',
    createdAt: now,
    updatedAt: now,
  });
  await client.orm.public.Organization.create({
    id: ORGANIZATION_ID,
    name: 'Erasure test',
    status: 'active',
  });
  await client.orm.public.OrganizationMembership.create({
    organizationId: ORGANIZATION_ID,
    userAccountId: id,
    role: 'owner',
  });
  return id;
}

function tokenHash() {
  return randomBytes(32).toString('hex');
}

function invite(invitedBy: string, invitationId: string, email = EMAIL) {
  const now = new Date();
  const repository = new PostgresOrganizationInvitationCreateRepository(
    client,
    createOperatorEmailOutbox(client, secrets),
  );
  return repository.createInvitation({
    context: createRequestContext({
      requestId: `req_${ulid()}`,
      receivedAt: now,
      deadlineMs: 5_000,
      organizationId: ORGANIZATION_ID,
      userId: invitedBy,
      scopes: [],
    }),
    invitationId,
    organizationId: ORGANIZATION_ID,
    email,
    role: 'member',
    invitedBy,
    tokenHash: tokenHash(),
    expiresAt: new Date(now.getTime() + 3_600_000),
    emailDelivery: { token: 'invitation-token', createdAt: now },
    now,
  });
}

async function queue(
  kind: EmailDeliveryKind,
  payload: object,
  options: {
    lease?: boolean;
    keyring?: EmailOutboxRuntimeSecrets;
    userAccountId?: string;
  } = {},
) {
  const id = `edr_${ulid()}`;
  await client.orm.public.EmailDeliveryRequest.create({
    id,
    kind,
    payloadCiphertext: (options.keyring
      ? createEmailPayloadCipher(options.keyring)
      : cipher
    ).encrypt(JSON.stringify(payload), { id, kind }),
    createdAt: new Date(),
    ...(options.userAccountId === undefined
      ? {}
      : { userAccountId: options.userAccountId }),
    ...(options.lease === true
      ? {
          leaseOwner: 'test-worker',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        }
      : {}),
  });
  return id;
}

it('refuses an active account and releases the identifiers of a closed account once', async () => {
  const userAccountId = await account('active');
  const command = promisify(execFile)(
    process.execPath,
    [
      'scripts/cli/cli.mjs',
      'user:erase',
      '--user',
      userAccountId,
      '--reviewed',
      'true',
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: testDatabaseUrl(),
        AIHUB_RUNTIME_CONNECTION_SECRETS_FILE: '',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
        SEAWEEDFS_USER_ASSET_BUCKET: 'aihub-user-assets',
        SEAWEEDFS_ACCESS_KEY_ID: 'fixture-access',
        SEAWEEDFS_SECRET_ACCESS_KEY: 'fixture-secret',
      },
    },
  );
  await expect(command).rejects.toHaveProperty('code', 1);
  await expect(command).rejects.toHaveProperty(
    'stdout',
    expect.stringContaining('must be closed before erasure'),
  );
  await expect(erase(userAccountId)).resolves.toEqual({ kind: 'not_closed' });
  await expect(
    client.orm.public.AuthIdentity.where({ userAccountId })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).resolves.toBe(1);
  await client.orm.public.UserAccount.where({ id: userAccountId }).updateFirst({
    status: 'closed',
  });

  await expect(erase(userAccountId)).resolves.toMatchObject({ kind: 'erased' });
  const erased = await client.orm.public.UserAccount.where((f) =>
    f.id.eq(userAccountId),
  ).firstOrThrow();
  expect(erased.username).toMatch(/^closed~[a-z2-7]{24}$/);

  const accounts = new PostgresUserAccountRepository(
    client,
    createOperatorEmailOutbox(client, secrets),
  );
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3_600_000);
  const tokenId = `evt_${ulid()}`;
  await expect(
    accounts.register({
      email: EMAIL,
      username: USERNAME,
      passwordHash: ARGON2ID_DUMMY_HASH,
      tokenId,
      tokenHash: tokenHash(),
      tokenExpiresAt: expiresAt,
      now,
      requiresPassword: false,
      emailDelivery: {
        kind: 'verification_email',
        credentialId: tokenId,
        createdAt: now,
        payload: {
          email: EMAIL,
          token: 'new-registration-token',
          expiresAt: expiresAt.toISOString(),
        },
      },
    }),
  ).resolves.toBe('queued');
  await expect(erase(userAccountId)).resolves.toMatchObject({ kind: 'erased' });
  await expect(
    client.orm.public.UserAccount.where({ id: userAccountId }).first(),
  ).resolves.toMatchObject({ username: erased.username });
  const registeredIdentity = await client.orm.public.AuthIdentity.where({
    canonicalEmail: EMAIL,
  })
    .select('userAccountId')
    .firstOrThrow();
  await expect(
    client.orm.public.UserAccount.where({
      id: registeredIdentity.userAccountId,
    })
      .select('username', 'status')
      .first(),
  ).resolves.toEqual({ username: USERNAME, status: 'pending_verification' });
  await expect(
    client.orm.public.EmailDeliveryRequest.where({
      credentialId: tokenId,
    }).first(),
  ).resolves.toMatchObject({ status: 'queued' });
});

it('keeps the denial event without restoring a redacted invitation email', async () => {
  const accountId = await account('closed');
  const actorId = await owner();
  const invitationId = `oiv_${ulid()}`;
  await invite(actorId, invitationId);
  await client.orm.public.OrganizationMembership.where({
    userAccountId: actorId,
  }).updateAndCount({ role: 'member' });
  const revoked = await client.transaction(async (transaction) => {
    await lockInvitationRecipient(transaction, EMAIL);
    const [backend] = await queryRawRows<{ pid: number }>(
      transaction,
      'SELECT pg_backend_pid() AS pid',
      [],
      { pid: 'pg/int4@1' },
    );
    const now = new Date();
    const revocation = new PostgresOrganizationInvitationRevokeRepository(
      client,
    )
      .revokeInvitation({
        context: createRequestContext({
          requestId: `req_${ulid()}`,
          receivedAt: now,
          deadlineMs: 5_000,
          organizationId: ORGANIZATION_ID,
          userId: actorId,
          scopes: [],
        }),
        actorUserId: actorId,
        organizationId: ORGANIZATION_ID,
        invitationId,
        now,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await waitForBlockedBy(pool, backend?.pid);
    await redactAccountAudit(transaction, [EMAIL], accountId);
    await eraseAccountInvitations(transaction, [EMAIL]);
    return { revocation };
  });
  await expect(revoked.revocation).resolves.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(
    client.orm.public.OrganizationAuditEvent.where({
      action: 'invitation.revoked',
      targetId: invitationId,
    })
      .select('outcome', 'targetLabel', 'actorUserAccountId')
      .first(),
  ).resolves.toEqual({
    outcome: 'denied',
    targetLabel: null,
    actorUserAccountId: actorId,
  });
});

it('retries failed historical audit redaction after the username is reused', async () => {
  const closedActor = await account('closed');
  const recipient = await owner();
  const activeActor = await account(
    'active',
    'alice_reused',
    'alice_reused@example.test',
  );
  for (const [actor, outcome] of [
    [closedActor, 'applied'],
    [closedActor, 'denied'],
    [activeActor, 'applied'],
  ] as const) {
    await client.orm.public.OrganizationAuditEvent.create({
      id: `oae_${ulid()}`,
      organizationId: ORGANIZATION_ID,
      actorUserAccountId: actor,
      action: 'membership.owner_transferred',
      outcome,
      targetType: 'membership',
      targetId: recipient,
      targetLabel: 'operator_bob',
      detail: { fromRole: 'member', previousOwnerUsername: USERNAME },
      requestId: `req_${ulid()}`,
      occurredAt: new Date(),
    });
  }
  await expect(
    erase(closedActor, undefined, undefined, async (...args) => {
      await redactAccountAudit(...args);
      throw new Error('Audit redaction interrupted before commit');
    }),
  ).resolves.toMatchObject({
    kind: 'incomplete',
    stores: { organization_audit_labels: 'failed' },
  });
  const failedWorkflow =
    await client.orm.public.UserAccountErasureWorkflow.where({
      userAccountId: closedActor,
    }).firstOrThrow();
  const failedSteps =
    await client.orm.public.UserAccountErasureWorkflowStep.where({
      operationId: failedWorkflow.operationId,
    }).all();
  expect(
    failedSteps.find(
      ({ stepName }) => stepName === 'organization_audit_labels',
    ),
  ).toMatchObject({
    status: 'failed',
    attempts: 1,
    lastErrorCode: 'identity_erasure_failed',
    completionEvidence: { status: 'failed' },
  });
  expect(failedWorkflow.status).toBe('action_required');
  const legacyTransfers = () =>
    client.orm.public.OrganizationAuditEvent.where({
      actorUserAccountId: closedActor,
    })
      .select('actorUserAccountId', 'targetLabel', 'detail')
      .all();
  const retainedTransfer = {
    actorUserAccountId: closedActor,
    targetLabel: 'operator_bob',
  };
  await expect(legacyTransfers()).resolves.toEqual([
    {
      ...retainedTransfer,
      detail: { fromRole: 'member', previousOwnerUsername: USERNAME },
    },
    {
      ...retainedTransfer,
      detail: { fromRole: 'member', previousOwnerUsername: USERNAME },
    },
  ]);
  await expect(erase(closedActor)).resolves.toMatchObject({
    kind: 'erased',
    stores: { organization_audit_labels: 'erased' },
  });
  await expect(legacyTransfers()).resolves.toEqual([
    { ...retainedTransfer, detail: { fromRole: 'member' } },
    { ...retainedTransfer, detail: { fromRole: 'member' } },
  ]);
  await expect(
    client.orm.public.OrganizationAuditEvent.where({
      actorUserAccountId: activeActor,
    }).first(),
  ).resolves.toMatchObject({ detail: { previousOwnerUsername: USERNAME } });
  await expect(erase(closedActor)).resolves.toMatchObject({
    kind: 'erased',
    stores: { organization_audit_labels: 'erased' },
  });
});

it('erases a populated account and keeps its memberships, sent invitations, and audit references', async () => {
  const userAccountId = await account('active');
  const actorId = await owner();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3_600_000);
  const liveCredentials = { userAccountId, expiresAt };
  const token = () => ({
    ...liveCredentials,
    tokenHash: tokenHash(),
    createdAt: now,
  });
  const incoming = [`oiv_${ulid()}`, `oiv_${ulid()}`, `oiv_${ulid()}`] as const;
  for (const id of incoming) {
    await expect(invite(actorId, id)).resolves.toEqual({ kind: 'created' });
  }
  // A historical invitation with no consumption marker can be past expiry.
  await client.orm.public.OrganizationInvitation.where({
    id: incoming[0],
  }).updateFirst({
    createdAt: new Date(now.getTime() - 3_600_000),
    expiresAt: now,
  });
  const sentId = `oiv_${ulid()}`;
  const sentEmail = 'carol@example.test';
  await client.orm.public.OrganizationInvitation.create({
    id: sentId,
    organizationId: ORGANIZATION_ID,
    email: sentEmail,
    role: 'member',
    invitedBy: userAccountId,
    tokenHash: tokenHash(),
    expiresAt,
    createdAt: now,
  });
  const sentRequest = await queue('organization_invite_email', {
    email: sentEmail,
    token: 'legacy-invite-token',
    expiresAt: expiresAt.toISOString(),
    organizationName: 'Erasure test',
    role: 'member',
    inviterUsername: USERNAME,
    futureField: 'retained',
  });
  await Promise.all([
    client.orm.public.OrganizationMembership.create({
      organizationId: ORGANIZATION_ID,
      userAccountId,
      role: 'member',
    }),
    client.orm.public.UserMfaFactor.create({
      userAccountId,
      factorId: `mfa_${ulid()}`,
      status: 'enabled',
      secretKeyId: 'test-key',
      secretCiphertext: 'ciphertext',
      createdAt: now,
      updatedAt: now,
    }),
    client.orm.public.UserMfaRecoveryCode.create({
      userAccountId,
      codeHash: tokenHash(),
      createdAt: now,
    }),
    client.orm.public.RefreshToken.create({
      ...liveCredentials,
      id: `rft_${ulid()}`,
      familyId: `rfs_${ulid()}`,
      tokenHash: tokenHash(),
      issuedAt: now,
    }),
    client.orm.public.WebSession.create({
      ...token(),
      id: `wbs_${ulid()}`,
      lastRenewedAt: now,
    }),
    client.orm.public.EmailVerificationToken.create({
      ...token(),
      id: `evt_${ulid()}`,
    }),
    client.orm.public.PasswordResetToken.create({
      ...token(),
      id: `prt_${ulid()}`,
    }),
  ]);
  const closure = createOperatorUserAccountClosureRepository(
    client,
    releaseClosingAccountMemberships,
  );
  await expect(
    closure.closeUserAccount({
      user: userAccountId,
      actorUsername: 'operator_bob',
      reason: 'subject_request',
      requestId: `req_${ulid()}`,
      occurredAt: now,
      dryRun: false,
    }),
  ).resolves.toMatchObject({ kind: 'closed' });

  await expect(erase(userAccountId)).resolves.toEqual({
    kind: 'erased',
    stores: {
      avatar: 'already absent',
      user_accounts: 'erased',
      auth_identities: 'erased',
      user_mfa_factors: 'erased',
      user_mfa_recovery_codes: 'erased',
      refresh_tokens: 'erased',
      web_sessions: 'erased',
      email_verification_tokens: 'erased',
      password_reset_tokens: 'erased',
      organization_audit_labels: 'erased',
      organization_invitations: 'erased',
      email_delivery_requests: 'erased',
    },
  });
  const accountRow = await client.orm.public.UserAccount.where({
    id: userAccountId,
  }).firstOrThrow();
  const [
    mfaFactor,
    emailVerificationToken,
    passwordResetToken,
    memberships,
    authIdentities,
    mfaRecoveryCodes,
    refreshTokens,
    webSessions,
  ] = await Promise.all([
    client.orm.public.UserMfaFactor.where({ userAccountId }).first(),
    client.orm.public.EmailVerificationToken.where({ userAccountId }).first(),
    client.orm.public.PasswordResetToken.where({ userAccountId }).first(),
    client.orm.public.OrganizationMembership.where({ userAccountId }).all(),
    client.orm.public.AuthIdentity.where({ userAccountId })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
    client.orm.public.UserMfaRecoveryCode.where({ userAccountId })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
    client.orm.public.RefreshToken.where({ userAccountId })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
    client.orm.public.WebSession.where({ userAccountId })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ]);
  const retained = {
    ...accountRow,
    mfaFactor,
    emailVerificationTokens: emailVerificationToken,
    passwordResetTokens: passwordResetToken,
    memberships,
    _count: { authIdentities, mfaRecoveryCodes, refreshTokens, webSessions },
  };
  expect(retained).toMatchObject({
    status: 'closed',
    mfaFactor: null,
    emailVerificationTokens: null,
    passwordResetTokens: null,
    _count: {
      authIdentities: 0,
      mfaRecoveryCodes: 0,
      refreshTokens: 0,
      webSessions: 0,
    },
    memberships: [{ status: 'disabled' }],
  });
  await expect(
    client.orm.public.OrganizationInvitation.where({})
      .select('id', 'invitedBy')
      .all(),
  ).resolves.toEqual([{ id: sentId, invitedBy: userAccountId }]);
  const audits = await client.orm.public.OrganizationAuditEvent.where((f) =>
    f.targetId.in([...incoming]),
  )
    .select('actorUserAccountId', 'targetLabel')
    .all();
  expect(audits).toHaveLength(incoming.length);
  expect(
    audits.every(
      (row) => row.actorUserAccountId === actorId && row.targetLabel === null,
    ),
  ).toBe(true);
  await expect(
    client.orm.public.OrganizationAuditEvent.where({
      action: 'membership.disabled',
      targetId: userAccountId,
    })
      .select('actorUserAccountId', 'targetLabel')
      .first(),
  ).resolves.toEqual({ actorUserAccountId: actorId, targetLabel: null });
  await expect(
    client.orm.public.EmailDeliveryRequest.where({
      status: 'cancelled',
      payloadCiphertext: null,
    })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).resolves.toBe(incoming.length);
  const queued = await client.orm.public.EmailDeliveryRequest.where((f) =>
    f.id.eq(sentRequest),
  ).firstOrThrow();
  expect(queued.status).toBe('queued');
  expect(
    JSON.parse(
      cipher.decrypt(queued.payloadCiphertext ?? '', {
        id: sentRequest,
        kind: 'organization_invite_email',
      }),
    ),
  ).toMatchObject({
    email: sentEmail,
    token: 'legacy-invite-token',
    inviterUsername: retained.username,
    futureField: 'retained',
  });
});

it('keeps the identifiers for retry when a key is unavailable or a matching request is leased', async () => {
  const userAccountId = await account('closed');
  const retiredKeyring = {
    currentKeyId: 'old',
    keys: { old: Buffer.alloc(32, 2).toString('base64') },
  };
  const actorId = await owner();
  const unrelatedEmail = 'unrelated@example.test';
  const unrelatedId = `oiv_${ulid()}`;
  await expect(invite(actorId, unrelatedId, unrelatedEmail)).resolves.toEqual({
    kind: 'created',
  });
  await client.orm.public.EmailDeliveryRequest.where({
    credentialId: unrelatedId,
  }).updateAndCount({ payloadCiphertext: 'unreadable unrelated payload' });
  const incoming = await queue(
    'password_changed_notification',
    { email: EMAIL },
    { keyring: retiredKeyring },
  );
  const referenced = await queue(
    'api_key_near_expiry_notification',
    {
      userAccountId,
      organizationId: ORGANIZATION_ID,
      apiKeyIds: ['key-id'],
    },
    { lease: true },
  );
  await expect(erase(userAccountId)).resolves.toMatchObject({
    kind: 'incomplete',
    stores: { email_delivery_requests: 'failed' },
  });
  const bothKeys = {
    ...secrets,
    keys: { ...secrets.keys, ...retiredKeyring.keys },
  };
  await expect(
    erase(userAccountId, bothKeys, async () => 'erased'),
  ).resolves.toMatchObject({
    kind: 'incomplete',
    stores: {
      avatar: 'already absent',
      email_delivery_requests: 'in progress',
    },
  });
  await expect(
    client.orm.public.AuthIdentity.where((f) =>
      f.userAccountId.eq(userAccountId),
    ).first(),
  ).resolves.toMatchObject({ canonicalEmail: EMAIL });
  await expect(
    client.orm.public.UserAccount.where({ id: userAccountId }).first(),
  ).resolves.toMatchObject({ username: USERNAME });
  await client.orm.public.EmailDeliveryRequest.where({
    id: referenced,
  }).updateFirst({ leaseOwner: null });
  await expect(erase(userAccountId, bothKeys)).resolves.toMatchObject({
    kind: 'erased',
  });
  await expect(
    client.orm.public.EmailDeliveryRequest.where((f, { fns }) =>
      fns.and(
        f.id.in([incoming, referenced]),
        f.status.eq('cancelled'),
        f.payloadCiphertext.isNull(),
      ),
    )
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).resolves.toBe(2);
  await expect(
    client.orm.public.EmailDeliveryRequest.where({
      credentialId: unrelatedId,
    }).first(),
  ).resolves.toMatchObject({ status: 'queued' });
});

it('includes a concurrent invitation that commits before release and preserves later invitations', async () => {
  const userAccountId = await account('closed');
  const actorId = await owner();
  const blocker = await pool.connect();
  const beforeReleaseId = `oiv_${ulid()}`;
  try {
    await blocker.query('BEGIN');
    const {
      rows: [backend],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query(
      'SELECT id FROM organizations WHERE id = $1 FOR UPDATE',
      [ORGANIZATION_ID],
    );
    const writing = invite(actorId, beforeReleaseId);
    const writerPid = await waitForBlockedBy(pool, backend?.pid);
    const erasing = erase(userAccountId);
    await waitForBlockedBy(pool, writerPid);
    await blocker.query('COMMIT');
    await expect(writing).resolves.toEqual({ kind: 'created' });
    await expect(erasing).resolves.toMatchObject({ kind: 'erased' });
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await expect(
    client.orm.public.OrganizationInvitation.where({
      id: beforeReleaseId,
    }).first(),
  ).resolves.toBeNull();
  await expect(
    client.orm.public.OrganizationAuditEvent.where({
      targetId: beforeReleaseId,
    }).first(),
  ).resolves.toMatchObject({ targetLabel: null });
  await expect(
    client.orm.public.EmailDeliveryRequest.where({
      credentialId: beforeReleaseId,
    }).first(),
  ).resolves.toMatchObject({ status: 'cancelled', payloadCiphertext: null });
  const afterReleaseId = `oiv_${ulid()}`;
  await expect(invite(actorId, afterReleaseId)).resolves.toEqual({
    kind: 'created',
  });
  await expect(erase(userAccountId)).resolves.toMatchObject({ kind: 'erased' });
  await expect(
    client.orm.public.OrganizationInvitation.where({
      id: afterReleaseId,
    }).first(),
  ).resolves.toMatchObject({ email: EMAIL });
});

it('resumes a tail-owned email through its durable cursor without scanning unrelated rows', async () => {
  const userAccountId = await account('closed');
  const unrelated = await account(
    'active',
    'unrelated',
    'unrelated@example.test',
  );
  for (let index = 0; index < 6; index += 1) {
    await queue(
      'password_changed_notification',
      { email: 'unrelated@example.test' },
      { userAccountId: unrelated },
    );
  }
  // One full owned page precedes the target.
  for (let index = 0; index < 100; index += 1) {
    await queue(
      'password_changed_notification',
      { email: EMAIL },
      { userAccountId },
    );
  }
  const target = await queue(
    'password_changed_notification',
    { email: EMAIL },
    { userAccountId },
  );
  const seeded = await pool.query<{ readonly id: string }>(
    `SELECT id FROM email_delivery_requests
     WHERE user_account_id = $1 AND status = 'queued'
     ORDER BY id`,
    [userAccountId],
  );
  const targetRank = seeded.rows.findIndex(({ id }) => id === target);
  if (targetRank < 5) {
    throw new Error(`target ranks ${targetRank} of ${seeded.rows.length}`);
  }
  await expect(erase(userAccountId)).resolves.toMatchObject({
    kind: 'incomplete',
    stores: { email_delivery_requests: 'in progress' },
  });
  const workflow = await client.orm.public.UserAccountErasureWorkflow.where(
    (f) => f.userAccountId.eq(userAccountId),
  ).firstOrThrow();
  const step = await client.orm.public.UserAccountErasureWorkflowStep.where({
    operationId: workflow.operationId,
    stepName: 'email_delivery_requests',
  }).firstOrThrow();
  expect(step.completionEvidence).toMatchObject({
    cursor: expect.any(String) as string,
  });

  for (let pass = 0; pass < 5; pass += 1) {
    const result = await erase(userAccountId);
    if (result.kind === 'erased') break;
    expect(result).toMatchObject({
      kind: 'incomplete',
      stores: { email_delivery_requests: 'in progress' },
    });
  }
  await expect(
    client.orm.public.EmailDeliveryRequest.where({ id: target }).first(),
  ).resolves.toMatchObject({ status: 'cancelled', payloadCiphertext: null });
  await expect(
    client.orm.public.EmailDeliveryRequest.where({
      userAccountId: unrelated,
      status: 'queued',
    })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).resolves.toBe(6);
});
