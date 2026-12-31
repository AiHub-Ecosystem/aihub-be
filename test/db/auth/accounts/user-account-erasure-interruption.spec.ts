import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { EraseUserAccount } from '@/modules/auth/shared/application/user-account-erasure';
import type {
  ErasureStoreStatus,
  UserAccountErasureStore,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import { PostgresUserAccountErasureRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-erasure.repository';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';

const EMAIL = 'alice@example.test';
const STEP_NAMES = [
  'auth_identities',
  'avatar',
  'email_delivery_requests',
  'email_verification_tokens',
  'organization_audit_labels',
  'organization_invitations',
  'password_reset_tokens',
  'refresh_tokens',
  'user_accounts',
  'user_mfa_factors',
  'user_mfa_recovery_codes',
  'web_sessions',
] as const;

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

async function account(): Promise<string> {
  const userAccountId = `usr_${ulid()}`;
  await client.orm.public.UserAccount.create({
    id: userAccountId,
    status: 'closed',
    username: 'alice',
    createdAt: new Date(),
    updatedAt: new Date(),
    authIdentities: (nested) =>
      nested.create({
        id: `auth_${ulid()}`,
        provider: 'password',
        canonicalEmail: EMAIL,
        passwordHash: ARGON2ID_DUMMY_HASH,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
  });
  return userAccountId;
}

interface SnapshotStep {
  readonly name: string;
  readonly status: string;
  readonly attempts: number;
  readonly leaseExpiresAt: Date | null;
}

interface Snapshot {
  readonly operationId: string;
  readonly status: string;
  readonly steps: readonly SnapshotStep[];
}

async function snapshot(userAccountId: string): Promise<Snapshot> {
  const workflow = await client.orm.public.UserAccountErasureWorkflow.where({
    userAccountId,
  }).first();
  if (workflow === null) throw new Error('erasure workflow is missing');
  const steps = await client.orm.public.UserAccountErasureWorkflowStep.where({
    operationId: workflow.operationId,
  }).all();
  return {
    operationId: workflow.operationId,
    status: workflow.status,
    steps: steps
      .map((step) => ({
        name: step.stepName,
        status: step.status,
        attempts: step.attempts,
        leaseExpiresAt: step.leaseExpiresAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function stepOf(snap: Snapshot, name: string): SnapshotStep {
  const step = snap.steps.find((candidate) => candidate.name === name);
  if (step === undefined) throw new Error(`step ${name} is missing`);
  return step;
}

function expectAttempts(
  snap: Snapshot,
  expected: Readonly<Record<string, number>>,
): void {
  for (const step of snap.steps) {
    expect({ name: step.name, attempts: step.attempts }).toEqual({
      name: step.name,
      attempts: expected[step.name] ?? 1,
    });
  }
}

async function expectOneStableWorkflow(
  userAccountId: string,
  before: Snapshot,
): Promise<Snapshot> {
  await expect(
    client.orm.public.UserAccountErasureWorkflow.where({ userAccountId })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).resolves.toBe(1);
  const after = await snapshot(userAccountId);
  expect(after.operationId).toBe(before.operationId);
  expect(after.steps.map(({ name }) => name)).toEqual(
    before.steps.map(({ name }) => name),
  );
  expect(after.steps.map(({ name }) => name)).toEqual([...STEP_NAMES]);
  return after;
}

interface Harness {
  readonly erase: (userAccountId: string) => Promise<{
    readonly kind: string;
  }>;
  readonly avatarCalls: () => number;
  readonly avatarResults: readonly ErasureStoreStatus[];
  readonly emailCalls: () => number;
  readonly redactCalls: () => number;
}

function harness(
  options: {
    readonly avatar?: (call: number) => Promise<ErasureStoreStatus>;
    readonly redact?: typeof redactAccountAudit;
    readonly patch?: (
      real: PostgresUserAccountErasureRepository,
    ) => Partial<UserAccountErasureStore>;
  } = {},
): Harness {
  let avatarCalls = 0;
  const avatarResults: ErasureStoreStatus[] = [];
  let emailCalls = 0;
  let redactCalls = 0;
  const real = new PostgresUserAccountErasureRepository(
    client,
    async () => {
      emailCalls += 1;
      return { status: 'already absent' as const };
    },
    {
      lockInvitationRecipient,
      findInvitationCredentials,
      redactAccountAudit: async (
        ...args: Parameters<typeof redactAccountAudit>
      ) => {
        redactCalls += 1;
        const redact = options.redact ?? redactAccountAudit;
        return redact(...args);
      },
      eraseAccountInvitations,
    },
  );
  const patch = options.patch?.(real) ?? {};
  const store: UserAccountErasureStore = {
    accountStatus: patch.accountStatus ?? ((id) => real.accountStatus(id)),
    beginWorkflow: patch.beginWorkflow ?? ((id) => real.beginWorkflow(id)),
    claimStep: patch.claimStep ?? ((id, step) => real.claimStep(id, step)),
    recordStep:
      patch.recordStep ??
      ((id, step, token, status, errorCode) =>
        real.recordStep(id, step, token, status, errorCode)),
    eraseCredential:
      patch.eraseCredential ?? ((id, step) => real.eraseCredential(id, step)),
    eraseIdentity: patch.eraseIdentity ?? ((id) => real.eraseIdentity(id)),
    finalizeWorkflow:
      patch.finalizeWorkflow ?? ((id) => real.finalizeWorkflow(id)),
    close: patch.close ?? (() => real.close()),
  };
  const avatar = async (
    _userAccountId: string,
  ): Promise<ErasureStoreStatus> => {
    avatarCalls += 1;
    const result = await (
      options.avatar ?? (async () => 'already absent' as const)
    )(avatarCalls);
    avatarResults.push(result);
    return result;
  };
  return {
    erase: async (userAccountId) =>
      new EraseUserAccount(store, avatar).erase(userAccountId),
    avatarCalls: () => avatarCalls,
    avatarResults,
    emailCalls: () => emailCalls,
    redactCalls: () => redactCalls,
  };
}

async function expectRerunErases(
  run: Harness,
  userAccountId: string,
  before: Snapshot,
): Promise<Snapshot> {
  await expect(run.erase(userAccountId)).resolves.toMatchObject({
    kind: 'erased',
  });
  const after = await expectOneStableWorkflow(userAccountId, before);
  expect(after.status).toBe('completed');
  expectAttempts(after, {});
  expect(run.avatarCalls()).toBe(1);
  expect(run.emailCalls()).toBe(1);
  expect(run.redactCalls()).toBe(1);
  return after;
}

it('resumes after beginWorkflow when the Avatar claim path fails', async () => {
  const userAccountId = await account();
  let injected = false;
  const run = harness({
    patch: (real) => ({
      claimStep: async (
        ...args: Parameters<UserAccountErasureStore['claimStep']>
      ) => {
        if (!injected) {
          injected = true;
          throw new Error('injected claim failure');
        }
        return real.claimStep(...args);
      },
    }),
  });

  await expect(run.erase(userAccountId)).rejects.toThrow(
    'injected claim failure',
  );
  const before = await snapshot(userAccountId);
  expect(before.status).toBe('in_progress');
  expect(
    before.steps.every(
      ({ status, attempts }) => status === 'pending' && attempts === 0,
    ),
  ).toBe(true);
  expect(run.avatarCalls()).toBe(0);

  await expect(run.erase(userAccountId)).resolves.toMatchObject({
    kind: 'erased',
  });
  const after = await expectOneStableWorkflow(userAccountId, before);
  expect(after.status).toBe('completed');
  expectAttempts(after, {});
  expect(run.avatarCalls()).toBe(1);
});

it('resumes after the Avatar claim when the Avatar effect fails', async () => {
  const userAccountId = await account();
  const run = harness({
    avatar: async (call) => {
      if (call === 1) throw new Error('injected Avatar failure');
      return 'already absent';
    },
  });

  await expect(run.erase(userAccountId)).resolves.toMatchObject({
    kind: 'incomplete',
    stores: { avatar: 'failed' },
  });
  const before = await snapshot(userAccountId);
  expect(before.status).toBe('action_required');
  expect(stepOf(before, 'avatar')).toMatchObject({
    status: 'failed',
    attempts: 1,
  });
  expectAttempts(before, { avatar: 1 });
  expect(
    before.steps
      .filter(({ name }) => name !== 'avatar')
      .every(({ status }) => status === 'completed'),
  ).toBe(true);

  await expect(run.erase(userAccountId)).resolves.toMatchObject({
    kind: 'erased',
  });
  const after = await expectOneStableWorkflow(userAccountId, before);
  expect(after.status).toBe('completed');
  expectAttempts(after, { avatar: 2 });
  expect(run.avatarCalls()).toBe(2);
  // Completed steps were not re-executed on the rerun.
  expect(run.emailCalls()).toBe(1);
  expect(run.redactCalls()).toBe(1);
});

it('reclaims an expired Avatar lease after a crash before recordStep', async () => {
  const userAccountId = await account();
  let injected = false;
  const run = harness({
    avatar: async (call) => (call === 1 ? 'erased' : 'already absent'),
    patch: (real) => ({
      recordStep: async (
        ...args: Parameters<UserAccountErasureStore['recordStep']>
      ) => {
        if (!injected) {
          injected = true;
          throw new Error('injected record failure');
        }
        return real.recordStep(...args);
      },
    }),
  });

  await expect(run.erase(userAccountId)).rejects.toThrow(
    'injected record failure',
  );
  const before = await snapshot(userAccountId);
  expect(before.status).toBe('in_progress');
  const avatar = stepOf(before, 'avatar');
  expect(avatar).toMatchObject({ status: 'running', attempts: 1 });
  expect(avatar.leaseExpiresAt?.getTime()).toBeGreaterThan(Date.now());
  expect(run.avatarCalls()).toBe(1);

  // Expire the lease the way the fencing test does, then rerun.
  await client.orm.public.UserAccountErasureWorkflowStep.where({
    operationId: before.operationId,
    stepName: 'avatar',
  }).updateAndCount({ leaseExpiresAt: new Date(Date.now() - 1_000) });

  await expect(run.erase(userAccountId)).resolves.toMatchObject({
    kind: 'erased',
    stores: { avatar: 'already absent' },
  });
  const after = await expectOneStableWorkflow(userAccountId, before);
  expect(after.status).toBe('completed');
  expectAttempts(after, { avatar: 2 });
  // The repeatable Avatar delete ran twice; the second found it absent.
  expect(run.avatarCalls()).toBe(2);
  expect(run.avatarResults).toEqual(['erased', 'already absent']);
  expect(run.emailCalls()).toBe(1);
  expect(run.redactCalls()).toBe(1);
});

it('resumes between credential steps without repeating completed ones', async () => {
  const userAccountId = await account();
  let injected = false;
  const run = harness({
    patch: (real) => ({
      eraseCredential: async (
        userId: string,
        stepName: Parameters<UserAccountErasureStore['eraseCredential']>[1],
      ) => {
        if (stepName === 'refresh_tokens' && !injected) {
          injected = true;
          throw new Error('injected credential failure');
        }
        return real.eraseCredential(userId, stepName);
      },
    }),
  });

  await expect(run.erase(userAccountId)).rejects.toThrow(
    'injected credential failure',
  );
  const before = await snapshot(userAccountId);
  expect(before.status).toBe('in_progress');
  expect(stepOf(before, 'avatar')).toMatchObject({
    status: 'completed',
    attempts: 1,
  });
  expect(stepOf(before, 'user_mfa_factors')).toMatchObject({
    status: 'completed',
    attempts: 1,
  });
  expect(stepOf(before, 'user_mfa_recovery_codes')).toMatchObject({
    status: 'completed',
    attempts: 1,
  });
  expect(stepOf(before, 'refresh_tokens')).toMatchObject({
    status: 'pending',
    attempts: 0,
  });
  expect(run.avatarCalls()).toBe(1);

  await expectRerunErases(run, userAccountId, before);
});

it('resumes inside the identity transaction after it rolls back', async () => {
  const userAccountId = await account();
  let injected = false;
  const run = harness({
    redact: async (...args: Parameters<typeof redactAccountAudit>) => {
      if (!injected) {
        injected = true;
        throw new Error('injected identity failure');
      }
      return redactAccountAudit(...args);
    },
  });

  await expect(run.erase(userAccountId)).resolves.toMatchObject({
    kind: 'incomplete',
    stores: { organization_audit_labels: 'failed' },
  });
  const before = await snapshot(userAccountId);
  expect(before.status).toBe('action_required');
  expect(stepOf(before, 'organization_audit_labels')).toMatchObject({
    status: 'failed',
    attempts: 1,
  });
  for (const name of [
    'email_delivery_requests',
    'organization_invitations',
    'auth_identities',
    'user_accounts',
  ] as const) {
    expect(stepOf(before, name)).toMatchObject({
      status: 'pending',
      attempts: 0,
    });
  }
  expect(stepOf(before, 'avatar')).toMatchObject({
    status: 'completed',
    attempts: 1,
  });
  // The transaction rolled back: the identifier release never committed.
  await expect(
    client.orm.public.AuthIdentity.where({ userAccountId })
      .aggregate((aggregate) => ({ count: aggregate.count() }))
      .then(({ count }) => count),
  ).resolves.toBe(1);

  await expect(run.erase(userAccountId)).resolves.toMatchObject({
    kind: 'erased',
  });
  const after = await expectOneStableWorkflow(userAccountId, before);
  expect(after.status).toBe('completed');
  expectAttempts(after, { organization_audit_labels: 2 });
  expect(run.avatarCalls()).toBe(1);
  // The identity transaction itself reran; no completed step did.
  expect(run.emailCalls()).toBe(2);
  expect(run.redactCalls()).toBe(2);
});

it('completes on rerun when interrupted after identity, before finalizeWorkflow', async () => {
  const userAccountId = await account();
  let injected = false;
  const run = harness({
    patch: (real) => ({
      finalizeWorkflow: async (userId: string) => {
        if (!injected) {
          injected = true;
          throw new Error('injected finalize failure');
        }
        return real.finalizeWorkflow(userId);
      },
    }),
  });

  await expect(run.erase(userAccountId)).rejects.toThrow(
    'injected finalize failure',
  );
  const before = await snapshot(userAccountId);
  expect(before.status).toBe('in_progress');
  expect(
    before.steps.every(
      ({ status, attempts }) => status === 'completed' && attempts === 1,
    ),
  ).toBe(true);

  // Every confirmed effect was settled, so none ran again on the rerun.
  await expectRerunErases(run, userAccountId, before);
});
