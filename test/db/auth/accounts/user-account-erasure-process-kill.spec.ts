import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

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

async function waitForClaim(worker: ChildProcess): Promise<void> {
  const stdout = worker.stdout;
  if (stdout === null) throw new Error('crash worker has no stdout');
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: stdout });
    let output = '';
    lines.on('line', (line: string) => {
      output += `${line}\n`;
      if (/^ERASURE_AVATAR_CLAIMED:\d+$/.test(line)) {
        lines.close();
        resolve();
      }
    });
    worker.once('exit', (code, signal) => {
      lines.close();
      reject(
        new Error(
          `crash worker exited before claiming Avatar (${code ?? signal}): ${output}`,
        ),
      );
    });
  });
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
    await client.userAccount.create({
      data: {
        id: userAccountId,
        username: `closed_${ulid().slice(0, 24)}`,
        status: 'closed',
        createdAt: new Date(),
        updatedAt: new Date(),
        authIdentities: {
          create: {
            id: `auth_${ulid()}`,
            provider: 'password',
            canonicalEmail: `${ulid()}@example.test`,
            passwordHash: ARGON2ID_DUMMY_HASH,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
      },
    });

    const worker = startCrashWorker(userAccountId);
    try {
      await waitForClaim(worker);
      await stopWorker(worker);
    } finally {
      await stopWorker(worker);
    }
    expect(worker.signalCode).toBe('SIGKILL');

    const workflow = await client.userAccountErasureWorkflow.findUniqueOrThrow({
      where: { userAccountId },
    });
    await client.userAccountErasureWorkflowStep.updateMany({
      where: { operationId: workflow.operationId, stepName: 'avatar' },
      data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
    });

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
      client.userAccountErasureWorkflow.findUniqueOrThrow({
        where: { userAccountId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: 'in_progress' });
    await expect(
      client.userAccountErasureWorkflowStep.findUniqueOrThrow({
        where: {
          operationId_stepName: {
            operationId: workflow.operationId,
            stepName: 'avatar',
          },
        },
      }),
    ).resolves.toMatchObject({
      status: 'completed',
      attempts: 2,
      claimToken: 2n,
      completionEvidence: { status: 'already absent' },
    });
  }, 120_000);
});
