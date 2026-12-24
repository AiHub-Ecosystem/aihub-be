import { randomBytes } from 'node:crypto';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Pool, PoolClient } from 'pg';
import { ulid } from 'ulid';
import { userAccountReferences } from '../../shared/fixtures/user-account-references';

import { AppModule } from '@/app.module';
import { createCliRuntimeSecretProvider } from '@/cli/clients/runtime/runtime-secret-provider';
import { generateRequestId } from '@/common/request-context/request-id';
import { EMAIL_DELIVERY_KINDS } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import { createEmailPayloadCipher } from '@/modules/auth/email-delivery/infrastructure/payload-cipher/email-payload-cipher';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import {
  createOperatorUserAccountClosureRepository,
  createUserAccountErasure,
} from '@/modules/auth/public/user-account-status';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { ALLOW_ALL_AUTH_RATE_LIMITER } from '@/modules/auth/testing/stubs/allow-all-auth-rate-limiter';
import { verifiedUserAccessToken } from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { USER_ACCESS_TOKEN_VERIFIER } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import type { StoredAvatarObject } from '@/modules/avatar/application/avatar-storage.port';
import { AvatarErasure } from '@/modules/avatar/application/lifecycle/avatar-erasure';
import { avatarObjectKey } from '@/modules/avatar/domain/avatar';
import { PostgresAvatarRepository } from '@/modules/avatar/infrastructure/postgres-avatar.repository';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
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

// Each exception permits an opaque ID only, never the original email or username.
const RETAINED: Readonly<Record<string, string>> = {
  'user_accounts.id': 'ADR-0209 §6–7: opaque account, placeholder username.',
  'organization_members.user_account_id':
    'ADR-0210 §1: memberships remain disabled.',
  'organizations.created_by_user_account_id':
    'ADR-0222 §2: closure preserves creating-account attribution.',
  'organization_invitations.invited_by':
    'ADR-0209 §6: sent invitations retain the opaque inviter.',
  'organization_audit_events.actor_user_account_id':
    'ADR-0209 §5: retain the actor; redact labels and detail.',
  'organization_audit_events.target_id':
    'ADR-0209 §6: retained membership audit targets use opaque IDs.',
  'user_account_status_audits.user_account_id':
    'ADR-0209 §8: append-only closure evidence.',
  'user_account_status_audits.actor_user_account_id':
    'ADR-0209 §8: retain the opaque closure actor.',
  'api_keys.created_by': 'ADR-0209 §6: attribution uses the placeholder.',
  'api_keys.last_rotated_by': 'ADR-0209 §6: attribution uses the placeholder.',
  'user_avatar_audits.user_account_id':
    'ADR-0214 §6: keep audits without image bytes or URLs.',
  'email_delivery_requests.inviter_id':
    'ADR-0213 §3: retain sent invitations; anonymize their sender payload.',
  'idempotency_records.actor_scope':
    'ADR-0209 §6: account scope records retain their existing expiry.',
  'user_account_erasure_workflows.user_account_id':
    'ADR-0231 §2: durable recovery retains the opaque account ID.',
  'security_journal.user_account_id':
    'ADR-0263/ADR-0278: the Security journal keeps the opaque account ID to re-apply closures and erasures after a restore.',
};

interface Account {
  id: string;
  email: string;
  username: string;
  organizationId: string;
  deliveryIds: string[];
}

let pool: Pool;
let client: PostgresAuthClient;
let app: NestFastifyApplication;
let callerId: string;
const secrets = createCliRuntimeSecretProvider().getSnapshot().emailOutbox;
const cipher = createEmailPayloadCipher(secrets);
const objects = new Map<string, StoredAvatarObject>();
const storage = {
  describeFinalObject: async (key: string) => objects.get(key),
  deleteObject: async (key: string) => {
    objects.delete(key);
  },
  async *listObjects(prefix: string) {
    for (const [objectKey, object] of objects) {
      if (objectKey.startsWith(prefix))
        yield { objectKey, lastModified: object.lastModified };
    }
  },
};

beforeAll(async () => {
  process.env['DATABASE_URL'] = testDatabaseUrl();
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AUTH_RATE_LIMITER)
    .useValue(ALLOW_ALL_AUTH_RATE_LIMITER)
    .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
    .useValue({
      verify: async () =>
        verifiedUserAccessToken(callerId, 'jti_closure_proof'),
    })
    .compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({ genReqId: () => generateRequestId() }),
  );
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
  await client?.close();
  await pool?.end();
});

function hash(): string {
  return randomBytes(32).toString('hex');
}

async function seedAccount(username: string): Promise<Account> {
  const id = `usr_${ulid()}`;
  const email = `${username}@example.test`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 3_600_000);
  const verificationId = `evt_${ulid()}`;
  const resetId = `prt_${ulid()}`;
  const assetId = `ava_${ulid()}`;
  const grantId = `ava_${ulid()}`;
  const objectKey = avatarObjectKey(id, assetId);
  await client.userAccount.create({
    data: {
      id,
      username,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      authIdentities: {
        create: {
          id: `auth_${ulid()}`,
          provider: 'password',
          canonicalEmail: email,
          passwordHash: ARGON2ID_DUMMY_HASH,
          createdAt: now,
          updatedAt: now,
        },
      },
      mfaFactor: {
        create: {
          factorId: `mfa_${ulid()}`,
          status: 'enabled',
          secretKeyId: 'test',
          secretCiphertext: 'test-ciphertext',
          createdAt: now,
          updatedAt: now,
        },
      },
      mfaRecoveryCodes: {
        create: [
          { codeHash: hash(), createdAt: now },
          { codeHash: hash(), createdAt: now },
        ],
      },
      webSessions: {
        create: [1, 2].map(() => ({
          id: `wbs_${ulid()}`,
          tokenHash: hash(),
          createdAt: now,
          lastRenewedAt: now,
          expiresAt,
        })),
      },
      refreshTokens: {
        create: [1, 2].map(() => ({
          id: `rft_${ulid()}`,
          familyId: `rfs_${ulid()}`,
          tokenHash: hash(),
          issuedAt: now,
          expiresAt,
        })),
      },
      emailVerificationTokens: {
        create: {
          id: verificationId,
          tokenHash: hash(),
          createdAt: now,
          expiresAt,
        },
      },
      passwordResetTokens: {
        create: { id: resetId, tokenHash: hash(), createdAt: now, expiresAt },
      },
      avatar: {
        create: {
          id: assetId,
          objectKey,
          contentType: 'image/png',
          byteSize: 8,
          acceptedAt: now,
        },
      },
      avatarUploadGrants: {
        create: {
          id: grantId,
          objectKey: avatarObjectKey(id, grantId),
          createdAt: now,
          expiresAt,
        },
      },
      avatarAudits: {
        create: {
          id: `uaa_${ulid()}`,
          actorSource: 'authenticated_user',
          action: 'avatar.set',
          assetId,
          requestId: generateRequestId(),
          occurredAt: now,
        },
      },
    },
  });
  objects.set(objectKey, {
    contentType: 'image/png',
    byteSize: 8,
    lastModified: now,
  });
  const organizationId = `org_${ulid()}`;
  await client.organization.create({
    data: {
      id: organizationId,
      name: 'Closure proof organization',
      createdByUserAccountId: id,
      memberships: { create: { userAccountId: id, role: 'owner' } },
      apiKeys: {
        create: {
          id: `ak_${ulid()}`,
          name: 'Proof key',
          keyHash: randomBytes(32),
          keyPrefix: 'aihub_prod_test',
          createdBy: id,
          lastRotatedBy: id,
        },
      },
      auditEvents: {
        create: {
          id: `oae_${ulid()}`,
          actorUserAccountId: id,
          actorSource: 'authenticated_user',
          action: 'membership.owner_transferred',
          outcome: 'applied',
          targetType: 'membership',
          targetId: id,
          targetLabel: username,
          detail: { fromRole: 'member', previousOwnerUsername: username },
          requestId: generateRequestId(),
          occurredAt: now,
        },
      },
    },
  });
  const deliveryIds: string[] = [];
  for (const [kind, credentialId] of [
    ['verification_email', verificationId],
    ['password_reset_email', resetId],
  ] as const) {
    const deliveryId = `edr_${ulid()}`;
    await client.emailDeliveryRequest.create({
      data: {
        id: deliveryId,
        kind,
        credentialId,
        createdAt: now,
        payloadCiphertext: cipher.encrypt(
          JSON.stringify({
            email,
            token: 'test-token',
            expiresAt: expiresAt.toISOString(),
          }),
          { id: deliveryId, kind },
        ),
      },
    });
    deliveryIds.push(deliveryId);
  }
  return { id, email, username, organizationId, deliveryIds };
}

async function invite(
  actor: string,
  organizationId: string,
  email: string,
): Promise<void> {
  callerId = actor;
  const response = await app.inject({
    method: 'POST',
    url: `/v1/organizations/${organizationId}/invitations`,
    headers: {
      authorization: 'Bearer closure.proof.token',
      'idempotency-key': `proof-${ulid()}`,
    },
    payload: { email, role: 'member' },
  });
  expect(response.statusCode).toBe(201);
}

async function unexpectedReferences(
  connection: Pool | PoolClient,
  account: Account,
): Promise<string[]> {
  const unexpected: string[] = [];
  for (const reference of await userAccountReferences(connection, account)) {
    const retained =
      RETAINED[reference.table_name + '.' + reference.column_name];
    if (retained === undefined)
      unexpected.push(`${reference.table_name}.${reference.column_name}`);
    // Retention never exempts copied identifying fields, including JSON audit detail.
    const serialized = JSON.stringify(reference.rows);
    if (
      serialized.includes(account.email) ||
      serialized.includes(account.username)
    ) {
      unexpected.push(
        `${reference.table_name}.${reference.column_name}: identifying value`,
      );
    }
  }
  return unexpected;
}

it('proves User Account closure and erasure across the live schema (#288, #656, #2217)', async () => {
  await resetIdentityTables(pool);
  await pool.query('TRUNCATE TABLE idempotency_records');
  objects.clear();
  const subject = await seedAccount('closure_subject');
  const control = await seedAccount('closure_control');
  const inviter = await seedAccount('closure_inviter');
  await client.organizationMembership.create({
    data: {
      organizationId: subject.organizationId,
      userAccountId: inviter.id,
      role: 'owner',
    },
  });
  await client.organizationMembership.create({
    data: {
      organizationId: inviter.organizationId,
      userAccountId: subject.id,
      role: 'member',
      status: 'disabled',
    },
  });
  await invite(
    subject.id,
    subject.organizationId,
    'sent-recipient@example.test',
  );
  await invite(
    control.id,
    control.organizationId,
    'control-recipient@example.test',
  );
  // Another member's scope: no FK connects this durable replay to its recipient (#2217).
  await invite(inviter.id, inviter.organizationId, subject.email);
  await client.organizationInvitation.createMany({
    data: [true, false].map((consumed) => ({
      id: `oiv_${ulid()}`,
      organizationId: consumed
        ? inviter.organizationId
        : subject.organizationId,
      email: subject.email,
      invitedBy: inviter.id,
      role: 'member',
      tokenHash: hash(),
      createdAt: new Date(Date.now() - 3_600_000),
      expiresAt: new Date(Date.now() - 1000),
      consumedAt: consumed ? new Date() : null,
    })),
  });
  // Only one open invitation per Organization/address, including expired ones.
  const before = await userAccountReferences(pool, subject);
  expect(
    before.map(({ table_name, column_name }) => `${table_name}.${column_name}`),
  ).toEqual(
    expect.arrayContaining([
      'auth_identities.canonical_email',
      'user_mfa_factors.user_account_id',
      'user_mfa_recovery_codes.user_account_id',
      'web_sessions.user_account_id',
      'refresh_tokens.user_account_id',
      'email_verification_tokens.user_account_id',
      'password_reset_tokens.user_account_id',
      'user_avatars.user_account_id',
      'user_avatar_upload_grants.user_account_id',
      'organization_invitations.email',
      'organization_invitations.invited_by',
      'organization_audit_events.actor_user_account_id',
    ]),
  );
  const controlBefore = await userAccountReferences(pool, control);
  const controlMailBefore = await client.emailDeliveryRequest.findMany({
    where: { id: { in: control.deliveryIds } },
    orderBy: { id: 'asc' },
  });
  const controlObjectsBefore = [...objects].filter(([key]) =>
    key.startsWith(`users/${control.id}/`),
  );

  await expect(
    createOperatorUserAccountClosureRepository(
      client,
      releaseClosingAccountMemberships,
    ).closeUserAccount({
      user: subject.id,
      actorUsername: inviter.username,
      reason: 'subject_request',
      requestId: generateRequestId(),
      occurredAt: new Date(),
      dryRun: false,
    }),
  ).resolves.toMatchObject({ kind: 'closed' });
  const avatar = new AvatarErasure(
    new PostgresAvatarRepository(client),
    storage,
  );
  await expect(
    createUserAccountErasure(
      client,
      () => secrets,
      {
        lockInvitationRecipient,
        findInvitationCredentials,
        redactAccountAudit,
        eraseAccountInvitations,
      },
      (id) => avatar.erase(id),
    ).erase(subject.id),
  ).resolves.toMatchObject({ kind: 'erased' });
  await expect(unexpectedReferences(pool, subject)).resolves.toEqual([]);
  const erasedAccount = await client.userAccount.findUniqueOrThrow({
    where: { id: subject.id },
  });
  expect(erasedAccount.status).toBe('closed');
  expect(erasedAccount.username).toMatch(/^closed~[a-z2-7]{24}$/);
  await expect(
    client.organizationMembership.count({
      where: { userAccountId: subject.id, status: 'active' },
    }),
  ).resolves.toBe(0);
  await expect(
    client.organizationMembership.findUniqueOrThrow({
      where: {
        organizationId_userAccountId: {
          organizationId: subject.organizationId,
          userAccountId: inviter.id,
        },
      },
    }),
  ).resolves.toMatchObject({ role: 'owner', status: 'active' });
  expect(
    [...objects.keys()].some((key) => key.startsWith(`users/${subject.id}/`)),
  ).toBe(false);
  const replay = await pool.query<{ response_body: unknown }>(
    "SELECT response_body FROM idempotency_records WHERE operation = 'organizations.invitations.create'",
  );
  expect(replay.rows).toHaveLength(3);
  expect(JSON.stringify(replay.rows)).not.toContain(subject.email);
  for (const delivery of await client.emailDeliveryRequest.findMany()) {
    if (delivery.payloadCiphertext === null) continue;
    const kind = EMAIL_DELIVERY_KINDS.find((kind) => kind === delivery.kind);
    if (kind === undefined) throw new Error('unknown email delivery kind');
    const payload = cipher.decrypt(delivery.payloadCiphertext, {
      id: delivery.id,
      kind,
    });
    expect(payload).not.toContain(subject.email);
    expect(payload).not.toContain(subject.username);
  }
  await expect(userAccountReferences(pool, control)).resolves.toEqual(
    controlBefore,
  );
  await expect(
    client.emailDeliveryRequest.findMany({
      where: { id: { in: control.deliveryIds } },
      orderBy: { id: 'asc' },
    }),
  ).resolves.toEqual(controlMailBefore);
  expect(
    [...objects].filter(([key]) => key.startsWith(`users/${control.id}/`)),
  ).toEqual(controlObjectsBefore);

  const probe = await pool.connect();
  try {
    // PostgreSQL TEMP tables cannot reference permanent tables; this probe is dropped in finally.
    // Deliberately unfamiliar names prove FK discovery, independently of the naming heuristic.
    await probe.query(
      'CREATE TABLE closure_proof_probe (person text REFERENCES public.user_accounts(id))',
    );
    await probe.query('INSERT INTO closure_proof_probe (person) VALUES ($1)', [
      subject.id,
    ]);
    await expect(unexpectedReferences(probe, subject)).resolves.toEqual([
      'closure_proof_probe.person',
    ]);
  } finally {
    await probe.query('DROP TABLE IF EXISTS public.closure_proof_probe');
    probe.release();
  }
});
