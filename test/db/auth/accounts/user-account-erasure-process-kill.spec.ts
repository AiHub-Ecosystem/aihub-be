import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';

import { ulid } from 'ulid';

import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { PostgresUserAccountErasureRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-erasure.repository';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import type { Pool } from 'pg';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';
import { createPostgresAuthClient } from '../postgres-auth.client';

const database = {
  lockInvitationRecipient,
  findInvitationCredentials,
  redactAccountAudit,
  eraseAccountInvitations,
};

function startCrashWorker(userAccountId: string): ChildProcess {
  return spawn(
    process.execPath,
    [
      join(process.cwd(), 'node_modules/jest/bin/jest.js'),
      '--config',
      'jest.config.db-worker.cjs',
      '--runInBand',
      '--runTestsByPath',
      join(
        process.cwd(),
        'test/db/auth/accounts/user-account-erasure-process-kill.worker.spec.ts',
      ),
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ERASURE_USER_ACCOUNT_ID: userAccountId,
        DATABASE_URL: testDatabaseUrl(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

async function waitForClaim(
  worker: ChildProcess,
  client: ReturnType<typeof createPostgresAuthClient>,
  userAccountId: string,
): Promise<void> {
  const stdout = worker.stdout;
  const stderr = worker.stderr;
  if (stdout === null || stderr === null)
    throw new Error('crash worker output is unavailable');
  let output = '';
  for (const stream of [stdout, stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      output += chunk;
    });
  }
  // real-timer-ok: bound child startup and durable claim polling.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (worker.exitCode !== null || worker.signalCode !== null) {
      throw new Error(
        `crash worker exited before claiming Avatar (${worker.exitCode ?? worker.signalCode}): ${output}`,
      );
    }
    const workflow = await client.orm.public.UserAccountErasureWorkflow.where({
      userAccountId,
    })
      .select('operationId')
      .first();
    if (workflow !== null) {
      const step = await client.orm.public.UserAccountErasureWorkflowStep.where(
        {
          operationId: workflow.operationId,
          stepName: 'avatar',
        },
      )
        .select('status', 'attempts', 'leaseExpiresAt')
        .first();
      if (
        step?.status === 'running' &&
        step.attempts > 0 &&
        step.leaseExpiresAt !== null
      ) {
        return;
      }
    }
    // real-timer-ok: the worker must observe a lease committed by a separate process.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`crash worker did not claim Avatar: ${output}`);
}

async function stopWorker(worker: ChildProcess): Promise<void> {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = once(worker, 'exit');
  worker.kill('SIGKILL');
  await exited;
}

describe('User Account erasure process termination', () => {
  let pool: Pool;
  let client: ReturnType<typeof createPostgresAuthClient>;

  beforeAll(() => {
    pool = createTestPool();
    client = createPostgresAuthClient(testDatabaseUrl());
  });

  afterEach(async () => {
    await resetIdentityTables(pool);
  });

  afterAll(async () => {
    await client.close();
    await pool.end();
  });

  it('recovers a claimed step after a real process kill without accepting the old claim', async () => {
    const userAccountId = `usr_${ulid()}`;
    await client.orm.public.UserAccount.create({
      id: userAccountId,
      username: `closed_${ulid().slice(0, 24)}`,
      status: 'closed',
      createdAt: new Date(),
      updatedAt: new Date(),
      authIdentities: (nested) =>
        nested.create({
          id: `auth_${ulid()}`,
          provider: 'password',
          canonicalEmail: `${ulid()}@example.test`,
          passwordHash: ARGON2ID_DUMMY_HASH,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
    });

    const worker = startCrashWorker(userAccountId);
    try {
      await waitForClaim(worker, client, userAccountId);
      await stopWorker(worker);
    } finally {
      await stopWorker(worker);
    }
    expect(worker.signalCode).toBe('SIGKILL');

    const workflow = await client.orm.public.UserAccountErasureWorkflow.where({
      userAccountId,
    }).firstOrThrow();
    await client.orm.public.UserAccountErasureWorkflowStep.where({
      operationId: workflow.operationId,
      stepName: 'avatar',
    }).updateAndCount({ leaseExpiresAt: new Date(Date.now() - 1_000) });

    const repository = new PostgresUserAccountErasureRepository(
      client,
      async () => ({ status: 'already absent' }),
      database,
    );
    const replacement = await repository.claimStep(userAccountId, 'avatar');
    expect(replacement.kind).toBe('claimed');
    if (replacement.kind !== 'claimed')
      throw new Error('Expired Avatar step was not reclaimed');

    await expect(
      repository.recordStep(userAccountId, 'avatar', '1', 'erased'),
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

    await expect(
      client.orm.public.UserAccountErasureWorkflow.where((f) =>
        f.userAccountId.eq(userAccountId),
      )
        .select('status')
        .firstOrThrow(),
    ).resolves.toEqual({ status: 'in_progress' });
    await expect(
      client.orm.public.UserAccountErasureWorkflowStep.where({
        operationId: workflow.operationId,
        stepName: 'avatar',
      }).firstOrThrow(),
    ).resolves.toMatchObject({
      status: 'completed',
      attempts: 2,
      claimToken: 2n,
      completionEvidence: { status: 'already absent' },
    });
  }, 120_000);
});
