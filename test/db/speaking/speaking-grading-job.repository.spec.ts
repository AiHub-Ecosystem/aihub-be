import { executeRaw } from '@/modules/persistence/persistence.module';
import { Pool } from 'pg';
import { ulid } from 'ulid';

import { AppError } from '@/common/errors/app-error';
import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';
import { PostgresSpeakingV2ResultOwnershipRepository } from '@/modules/speaking/grading/infrastructure/postgres-speaking-v2-result-ownership.repository';
import {
  SPEAKING_QUESTION_RESULT as RESULT,
  meteringEvidenceForJob,
} from '../../support/speaking/speaking-grading-jobs.fixtures';
import { testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const client = createFixturePrismaClient(
  testDatabaseUrl(),
  undefined,
  'speaking-submit',
);
const repository = new PostgresSpeakingGradingJobRepository(
  client,
  releaseSandboxDispatchReservations,
  { read: async () => 0 },
);
const ownership = new PostgresSpeakingV2ResultOwnershipRepository(client);
const workerClient = createFixturePrismaClient(
  testDatabaseUrl(),
  undefined,
  'speaking-worker',
);
const workerRepository = new PostgresSpeakingGradingJobRepository(
  workerClient,
  releaseSandboxDispatchReservations,
  { read: async () => 0 },
);
const observerPool = new Pool({
  connectionString: testDatabaseUrl(),
  application_name: 'speaking-admission-observer',
  max: 2,
});
const NOW = new Date('2026-11-08T12:00:00.000Z');

function makeJob(
  overrides: Partial<NewSpeakingGradingJob> = {},
): NewSpeakingGradingJob {
  const defaults: NewSpeakingGradingJob = {
    jobId: 'sgj_' + ulid(),
    organizationId: 'org_' + ulid(),
    endUserId: 'learner-1',
    environment: 'production',
    identityMode: 'signed_assertion',
    apiKeyId: 'key_' + ulid(),
    maxConcurrent: 3,
    quotaTracked: true,
    quotaUnverified: false,
    audioAssetId: 'aud_' + ulid(),
    request: {
      part: 1,
      questionId: 'question-1',
      promptText: 'Describe a place.',
      testType: 'practice',
      testCode: 'practice-1',
      partResultId: 'part-result-1',
    },
    createdAt: NOW,
  };
  return {
    ...defaults,
    ...overrides,
    request: { ...defaults.request, ...overrides.request },
  };
}

function owner(job: NewSpeakingGradingJob) {
  return {
    organizationId: job.organizationId,
    endUserId: job.endUserId,
    environment: job.environment,
  };
}

async function createOrganization(organizationId: string): Promise<void> {
  await executeRaw(
    client,
    `INSERT INTO organizations (id, name, status) VALUES ($1, $2, 'active')
     ON CONFLICT DO NOTHING`,
    [organizationId, 'Speaking settlement test'],
  );
}

async function createAndClaimJob(job: NewSpeakingGradingJob): Promise<void> {
  await repository.create(job);
  await repository.claim({
    jobId: job.jobId,
    now: NOW,
    leaseExpiresAt: new Date(NOW.getTime() + 60_000),
    expireBefore: new Date(NOW.getTime() - 15 * 60_000),
  });
}

async function claimJobForWorker(job: NewSpeakingGradingJob): Promise<void> {
  await expect(
    workerRepository.claim({
      jobId: job.jobId,
      now: NOW,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      expireBefore: new Date(NOW.getTime() - 15 * 60_000),
    }),
  ).resolves.toMatchObject({ status: 'running' });
}

function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve() };
}

function roomFor(
  monthlyQuota: number | null,
): (inFlight: number, monthlyUsage: number) => boolean {
  return (inFlight, monthlyUsage) =>
    monthlyQuota !== null && inFlight + monthlyUsage < monthlyQuota;
}

async function expectNoAdmissionLockDuringAdmission(
  organizationId: string,
): Promise<void> {
  const result = await observerPool.query<{
    locked: boolean;
    openTransaction: boolean;
  }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM pg_locks
         WHERE locktype = 'advisory'
           AND classid = ((hashtextextended($1, 0) >> 32) & 4294967295)::oid
           AND objid = ((hashtextextended($1, 0) & 4294967295))::oid
           AND objsubid = 1
       ) AS locked,
       EXISTS (
         SELECT 1 FROM pg_stat_activity
         WHERE application_name = 'speaking-submit'
           AND state = 'idle in transaction'
       ) AS "openTransaction"`,
    [`speaking-grading-quota:${organizationId}`],
  );
  expect(result.rows[0]).toMatchObject({
    locked: false,
    openTransaction: false,
  });
}

async function waitForBlockedApplication(
  applicationName: string,
): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const waiting = await observerPool.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [applicationName],
    );
    if (waiting.rowCount !== 0) return;
  }
  throw new Error(`No lock wait observed for ${applicationName}`);
}

describe('Speaking grading job repository in PostgreSQL', () => {
  afterAll(async () =>
    Promise.all([client.close(), workerClient.close(), observerPool.end()]),
  );

  it("claims Organization B's accepted job ahead of Organization A's 120 queued jobs", async () => {
    const organizationA = 'org_' + ulid();
    const organizationB = 'org_' + ulid();
    const firstBacklogJob = makeJob({
      organizationId: organizationA,
      endUserId: 'learner-a',
      createdAt: new Date(NOW.getTime()),
    });
    const backlog = [
      firstBacklogJob,
      ...Array.from({ length: 120 }, (_, index) =>
        makeJob({
          organizationId: organizationA,
          endUserId: 'learner-a',
          createdAt: new Date(NOW.getTime() + index + 1),
        }),
      ),
    ];
    const acceptedByB = makeJob({
      organizationId: organizationB,
      endUserId: 'learner-b',
      createdAt: new Date(NOW.getTime() + 120_000),
    });
    await Promise.all([
      createOrganization(organizationA),
      createOrganization(organizationB),
    ]);

    try {
      // One connection at a time: 121 concurrent creates exhaust the pool and
      // fail with a P2024 acquisition timeout before the claim is exercised.
      for (const job of backlog) {
        await repository.create(job);
      }
      await claimJobForWorker(firstBacklogJob);
      await repository.create(acceptedByB);

      await expect(
        workerRepository.claimNext({
          environment: 'production',
          now: NOW,
          leaseExpiresAt: new Date(NOW.getTime() + 120_000),
          expireBefore: new Date(NOW.getTime() - 15 * 60_000),
        }),
      ).resolves.toMatchObject({
        jobId: acceptedByB.jobId,
        status: 'running',
      });
      const acceptedJob = await repository.findOwned(
        owner(acceptedByB),
        acceptedByB.jobId,
      );
      expect(acceptedJob).toMatchObject({ status: 'running' });
      expect(acceptedJob?.error).toBeUndefined();

      // A queue-expiry pass past every backlog deadline must not turn B's
      // accepted job into JOB_EXPIRED; it is running, not queued.
      const expired = await repository.expireQueued({
        createdBefore: new Date(NOW.getTime() + 130_000),
        error: {
          code: 'JOB_EXPIRED',
          message: 'Queued Speaking grading job expired',
          retryable: false,
        },
        completedAt: new Date(NOW.getTime() + 130_000),
      });
      expect(expired.map((job) => job.jobId)).not.toContain(acceptedByB.jobId);
    } finally {
      await Promise.all([
        repository.eraseByEndUser(owner(firstBacklogJob), 500),
        repository.eraseByEndUser(owner(acceptedByB), 500),
      ]);
    }
  });

  it('never returns the same job to two concurrent workers', async () => {
    const first = makeJob({
      createdAt: new Date(NOW.getTime()),
    });
    const second = makeJob({
      createdAt: new Date(NOW.getTime() + 1),
    });
    await Promise.all([
      createOrganization(first.organizationId),
      createOrganization(second.organizationId),
    ]);

    try {
      await Promise.all([repository.create(first), repository.create(second)]);
      const claims = await Promise.all([
        workerRepository.claimNext({
          environment: 'production',
          now: NOW,
          leaseExpiresAt: new Date(NOW.getTime() + 120_000),
          expireBefore: new Date(NOW.getTime() - 15 * 60_000),
        }),
        workerRepository.claimNext({
          environment: 'production',
          now: NOW,
          leaseExpiresAt: new Date(NOW.getTime() + 120_000),
          expireBefore: new Date(NOW.getTime() - 15 * 60_000),
        }),
      ]);

      expect(
        claims
          .map((claimed) => claimed?.jobId)
          .sort((left, right) => (left ?? '').localeCompare(right ?? '')),
      ).toEqual(
        [first.jobId, second.jobId].sort((left, right) =>
          left.localeCompare(right),
        ),
      );
    } finally {
      await Promise.all([
        repository.eraseByEndUser(owner(first), 500),
        repository.eraseByEndUser(owner(second), 500),
      ]);
    }
  });

  it('skips an Organization at its copied concurrency limit', async () => {
    const organizationA = 'org_' + ulid();
    const organizationB = 'org_' + ulid();
    const runningA = makeJob({
      organizationId: organizationA,
      endUserId: 'learner-a',
      maxConcurrent: 1,
      createdAt: new Date(NOW.getTime()),
    });
    const queuedA = makeJob({
      organizationId: organizationA,
      endUserId: 'learner-a',
      maxConcurrent: 1,
      createdAt: new Date(NOW.getTime() + 1),
    });
    const queuedB = makeJob({
      organizationId: organizationB,
      endUserId: 'learner-b',
      maxConcurrent: 1,
      createdAt: new Date(NOW.getTime() + 2),
    });
    await Promise.all([
      createOrganization(organizationA),
      createOrganization(organizationB),
    ]);

    try {
      await Promise.all(
        [runningA, queuedA, queuedB].map((job) => repository.create(job)),
      );
      await claimJobForWorker(runningA);

      await expect(
        workerRepository.claimNext({
          environment: 'production',
          now: NOW,
          leaseExpiresAt: new Date(NOW.getTime() + 120_000),
          expireBefore: new Date(NOW.getTime() - 15 * 60_000),
        }),
      ).resolves.toMatchObject({ jobId: queuedB.jobId, status: 'running' });
      await expect(
        repository.findOwned(owner(queuedA), queuedA.jobId),
      ).resolves.toMatchObject({ status: 'queued' });
    } finally {
      await Promise.all([
        repository.eraseByEndUser(owner(runningA), 500),
        repository.eraseByEndUser(owner(queuedB), 500),
      ]);
    }
  });

  it('claims nothing while every eligible Organization is at its limit', async () => {
    const organizationId = 'org_' + ulid();
    const running = makeJob({
      organizationId,
      maxConcurrent: 1,
      createdAt: new Date(NOW.getTime()),
    });
    const queued = makeJob({
      organizationId,
      maxConcurrent: 1,
      createdAt: new Date(NOW.getTime() + 1),
    });
    await createOrganization(organizationId);

    try {
      await Promise.all([
        repository.create(running),
        repository.create(queued),
      ]);
      await claimJobForWorker(running);

      await expect(
        workerRepository.claimNext({
          environment: 'production',
          now: NOW,
          leaseExpiresAt: new Date(NOW.getTime() + 120_000),
          expireBefore: new Date(NOW.getTime() - 15 * 60_000),
        }),
      ).resolves.toBeUndefined();
      await expect(
        repository.findOwned(owner(queued), queued.jobId),
      ).resolves.toMatchObject({ status: 'queued' });
    } finally {
      await repository.eraseByEndUser(owner(running), 500);
    }
  });

  it('reads the oldest queued creation time in each Environment', async () => {
    const production = makeJob();
    const sandbox = makeJob({
      organizationId: production.organizationId,
      environment: 'sandbox',
      createdAt: new Date(NOW.getTime() - 300_000),
    });
    const running = makeJob({
      organizationId: production.organizationId,
      createdAt: new Date(NOW.getTime() - 600_000),
    });
    const newer = makeJob({
      organizationId: production.organizationId,
      createdAt: new Date(NOW.getTime() + 60_000),
    });

    await createOrganization(production.organizationId);
    try {
      for (const job of [production, sandbox, running, newer]) {
        await repository.create(job);
      }
      await claimJobForWorker(running);

      await expect(repository.oldestQueuedCreatedAt()).resolves.toEqual({
        production: production.createdAt,
        sandbox: sandbox.createdAt,
      });
    } finally {
      await repository.eraseByEndUser(
        {
          organizationId: production.organizationId,
          endUserId: production.endUserId,
        },
        500,
      );
    }
  });

  it('commits the result with response and requested Part ownership only once', async () => {
    const job = makeJob();
    await createOrganization(job.organizationId);
    await repository.create(job);
    await claimJobForWorker(job);
    await ownership.record(owner(job), 'response', RESULT.meta.response_id);

    await expect(
      workerRepository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(true);
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toMatchObject({
      status: 'succeeded',
      result: RESULT,
    });
    await expect(
      ownership.findOwnedIds(owner(job), 'response', [RESULT.meta.response_id]),
    ).resolves.toEqual([RESULT.meta.response_id]);
    await expect(
      ownership.findOwnedIds(owner(job), 'part', ['part-result-1']),
    ).resolves.toEqual(['part-result-1']);
    await expect(
      workerRepository.succeed({
        jobId: job.jobId,
        result: {
          ...RESULT,
          meta: { ...RESULT.meta, response_id: 'late-response' },
        },
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(false);
    await expect(
      ownership.findOwnedIds(owner(job), 'response', ['late-response']),
    ).resolves.toEqual([]);
  });

  it.each(['settlement', 'erasure'] as const)(
    'does not leave ownership behind when %s wins the job-row lock',
    async (first) => {
      const job = makeJob();
      await createOrganization(job.organizationId);
      await repository.create(job);
      await claimJobForWorker(job);
      await workerRepository.markDispatchStarted(job.jobId, NOW);
      const settle = () =>
        workerRepository.succeed({
          jobId: job.jobId,
          result: RESULT,
          completedAt: NOW,
          meteringEvidence: meteringEvidenceForJob(job),
        });
      const erase = () => repository.eraseByEndUser(owner(job), 500);
      const blocker = await observerPool.connect();
      const attempts: Promise<boolean | number>[] = [];
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'SELECT job_id FROM speaking_grading_jobs WHERE job_id = $1 FOR UPDATE',
          [job.jobId],
        );
        attempts.push(first === 'settlement' ? settle() : erase());
        await waitForBlockedApplication(
          first === 'settlement' ? 'speaking-worker' : 'speaking-submit',
        );
        attempts.push(first === 'settlement' ? erase() : settle());
        await waitForBlockedApplication(
          first === 'settlement' ? 'speaking-submit' : 'speaking-worker',
        );
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
        await Promise.all(attempts);
      }

      await expect(Promise.all(attempts)).resolves.toEqual(
        first === 'settlement' ? [true, 1] : [1, false],
      );
      // Settlement and erasure are serialized on the job row. Ownership exists
      // only when settlement committed, and one bounded erase removes it.
      for (let remaining = first === 'settlement' ? 2 : 0; remaining > 0; ) {
        const erased = await ownership.eraseByEndUser(owner(job), 1);
        expect(erased).toBeGreaterThan(0);
        remaining -= erased;
      }
      await expect(
        repository.findOwned(owner(job), job.jobId),
      ).resolves.toBeUndefined();
      await expect(
        ownership.findOwnedIds(owner(job), 'response', [
          RESULT.meta.response_id,
        ]),
      ).resolves.toEqual([]);
      await expect(
        ownership.findOwnedIds(owner(job), 'part', ['part-result-1']),
      ).resolves.toEqual([]);
    },
  );

  it('rolls back settlement and ownership together when the ownership write fails', async () => {
    const job = makeJob();
    await repository.create(job);
    await claimJobForWorker(job);

    await observerPool.query(
      `ALTER TABLE speaking_v2_result_ownership
         ADD CONSTRAINT test_refuse_ownership
         CHECK (organization_id <> '${job.organizationId}') NOT VALID`,
    );
    try {
      await expect(
        workerRepository.succeed({
          jobId: job.jobId,
          result: RESULT,
          completedAt: NOW,
          meteringEvidence: meteringEvidenceForJob(job),
        }),
      ).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    } finally {
      await observerPool.query(
        'ALTER TABLE speaking_v2_result_ownership DROP CONSTRAINT test_refuse_ownership',
      );
    }
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toMatchObject({ status: 'running' });
    expect(
      (await repository.findOwned(owner(job), job.jobId))?.result,
    ).toBeUndefined();
    await expect(
      ownership.findOwnedIds(owner(job), 'response', [RESULT.meta.response_id]),
    ).resolves.toEqual([]);
    await expect(
      ownership.findOwnedIds(owner(job), 'part', ['part-result-1']),
    ).resolves.toEqual([]);
  });

  it('writes no ownership for a queued job and no Part ownership without a requested Part', async () => {
    const job = makeJob();
    const unlinked = {
      ...job,
      request: { part: 1 as const, questionId: 'question-1' },
    };
    await createOrganization(job.organizationId);
    await repository.create(unlinked);
    await expect(
      workerRepository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(false);
    await expect(
      ownership.findOwnedIds(owner(job), 'response', [RESULT.meta.response_id]),
    ).resolves.toEqual([]);
    await claimJobForWorker(unlinked);
    await expect(
      workerRepository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(true);
    await expect(
      ownership.findOwnedIds(owner(job), 'response', [RESULT.meta.response_id]),
    ).resolves.toEqual([RESULT.meta.response_id]);
    await expect(
      ownership.findOwnedIds(owner(job), 'part', ['part-result-1']),
    ).resolves.toEqual([]);
  });

  async function createClaimedSucceededJob(
    organizationId: string,
    completedAt: Date = NOW,
  ): Promise<NewSpeakingGradingJob> {
    const job = makeJob({ organizationId });
    await createOrganization(organizationId);
    await createAndClaimJob(job);
    await repository.succeed({
      jobId: job.jobId,
      result: RESULT,
      completedAt,
      meteringEvidence: meteringEvidenceForJob(job),
    });
    return job;
  }

  it('creates and returns a job only to its Organization, End-User ID and Environment', async () => {
    const job = makeJob();
    await repository.create(job);

    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toMatchObject({
      ...job,
      status: 'queued',
    });
    await expect(
      repository.findOwned(
        { ...owner(job), organizationId: 'org_' + ulid() },
        job.jobId,
      ),
    ).resolves.toBeUndefined();
  });

  it('labels provisioned Organizations with self-serve-identical terms as provisioned', async () => {
    const organizationId = 'org_' + ulid();
    const job = makeJob({
      organizationId,
      maxConcurrent: 5,
      quotaTracked: true,
    });
    await createOrganization(organizationId);
    await executeRaw(
      client,
      `UPDATE organizations
       SET max_concurrent = 5, monthly_request_quota = 1000, hard_stop_on_quota = true
       WHERE id = $1`,
      [organizationId],
    );
    await repository.create(job);

    await expect(
      repository.claim({
        jobId: job.jobId,
        now: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        expireBefore: new Date(NOW.getTime() - 15 * 60_000),
      }),
    ).resolves.toMatchObject({
      organizationClass: 'provisioned',
      maxConcurrent: 5,
      quotaTracked: true,
    });
  });

  it.each([
    ['production', true, 'self_serve'],
    ['production', false, 'provisioned'],
    ['sandbox', false, 'sandbox'],
  ] as const)(
    'classifies %s claims and expiry from Organization origin (self-serve: %s)',
    async (environment, selfServe, organizationClass) => {
      const organizationId = 'org_' + ulid();
      if (environment === 'production')
        await createOrganization(organizationId);
      if (selfServe) {
        const creatorId = 'usr_' + ulid();
        await executeRaw(
          client,
          `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
           VALUES ($1, $1, 'active', $2, $2)`,
          [creatorId, NOW],
        );
        await executeRaw(
          client,
          `UPDATE organizations SET created_by_user_account_id = $2 WHERE id = $1`,
          [organizationId, creatorId],
        );
      }
      const job = makeJob({ organizationId, environment });
      const expired = makeJob({
        organizationId,
        environment,
        createdAt: new Date(NOW.getTime() - 900_001),
      });
      await repository.create(job);
      await repository.create(expired);

      await expect(
        repository.claim({
          jobId: job.jobId,
          now: NOW,
          leaseExpiresAt: new Date(NOW.getTime() + 60_000),
          expireBefore: new Date(NOW.getTime() - 900_000),
        }),
      ).resolves.toMatchObject({ status: 'running', organizationClass });
      await expect(
        repository.expireQueued({
          createdBefore: new Date(NOW.getTime() - 900_000),
          completedAt: NOW,
          error: { code: 'JOB_EXPIRED', message: 'Expired', retryable: true },
        }),
      ).resolves.toContainEqual(
        expect.objectContaining({
          jobId: expired.jobId,
          status: 'failed',
          organizationClass,
        }),
      );
    },
  );

  it('allows exactly one concurrent claim and refuses a job past its queue deadline', async () => {
    const job = makeJob();
    await repository.create(job);

    const claims = await Promise.all([
      repository.claim({
        jobId: job.jobId,
        now: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        expireBefore: new Date(NOW.getTime() - 1),
      }),
      repository.claim({
        jobId: job.jobId,
        now: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        expireBefore: new Date(NOW.getTime() - 1),
      }),
    ]);

    expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
    expect(claims.find((claim) => claim !== undefined)).toMatchObject({
      status: 'running',
      maxConcurrent: 3,
    });

    const expired = makeJob({
      createdAt: new Date(NOW.getTime() - 16 * 60_000),
    });
    await repository.create(expired);
    await expect(
      repository.claim({
        jobId: expired.jobId,
        now: NOW,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        expireBefore: new Date(NOW.getTime() - 15 * 60_000),
      }),
    ).resolves.toMatchObject({
      status: 'failed',
      error: {
        code: 'JOB_EXPIRED',
        message: 'Speaking grading job expired before dispatch',
        retryable: true,
      },
    });
    await expect(
      repository.findOwned(owner(expired), expired.jobId),
    ).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'JOB_EXPIRED' },
    });
  });

  it('returns an unmarked running job to the queue and marks dispatch once', async () => {
    const job = makeJob();
    await repository.create(job);
    await repository.claim({
      jobId: job.jobId,
      now: NOW,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      expireBefore: new Date(NOW.getTime() - 15 * 60_000),
    });

    await expect(repository.returnToQueue(job.jobId)).resolves.toBe(true);
    await expect(repository.markDispatchStarted(job.jobId, NOW)).resolves.toBe(
      false,
    );
    await repository.claim({
      jobId: job.jobId,
      now: NOW,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      expireBefore: new Date(NOW.getTime() - 15 * 60_000),
    });
    await expect(repository.markDispatchStarted(job.jobId, NOW)).resolves.toBe(
      true,
    );
    await expect(repository.markDispatchStarted(job.jobId, NOW)).resolves.toBe(
      false,
    );
    await expect(repository.returnToQueue(job.jobId)).resolves.toBe(false);
  });

  it('lists stale queued jobs and releases expired pre-dispatch leases', async () => {
    const stale = makeJob({
      createdAt: new Date(NOW.getTime() - 120_000),
      environment: 'sandbox',
    });
    await repository.create(stale);
    await expect(
      repository.listStaleQueued({ createdBefore: NOW, limit: 100 }),
    ).resolves.toContainEqual({
      jobId: stale.jobId,
      environment: 'sandbox',
    });

    const leased = makeJob();
    await repository.create(leased);
    await repository.claim({
      jobId: leased.jobId,
      now: NOW,
      leaseExpiresAt: new Date(NOW.getTime() - 1),
      expireBefore: new Date(NOW.getTime() - 15 * 60_000),
    });
    await expect(repository.releaseExpiredLeases(NOW)).resolves.toContainEqual({
      jobId: leased.jobId,
      environment: 'production',
    });
    const requeued = await repository.findOwned(owner(leased), leased.jobId);
    expect(requeued).toMatchObject({ status: 'queued' });
    expect(requeued).not.toHaveProperty('leaseExpiresAt');
  });

  it('refuses a pre-dispatch failure after a reclaimed job marks dispatch', async () => {
    const job = makeJob();
    await createOrganization(job.organizationId);
    await repository.create(job);
    await claimJobForWorker(job);

    const reclaimedAt = new Date(NOW.getTime() + 60_000);
    await repository.releaseExpiredLeases(reclaimedAt);
    await expect(
      repository.claim({
        jobId: job.jobId,
        now: reclaimedAt,
        leaseExpiresAt: new Date(reclaimedAt.getTime() + 60_000),
        expireBefore: new Date(reclaimedAt.getTime() - 15 * 60_000),
      }),
    ).resolves.toMatchObject({ status: 'running' });
    await expect(
      repository.markDispatchStarted(job.jobId, reclaimedAt),
    ).resolves.toBe(true);

    const expiredAssetFailure = {
      jobId: job.jobId,
      error: {
        code: 'AUDIO_ASSET_EXPIRED',
        message: 'Speaking audio asset has expired',
        retryable: false,
      },
      completedAt: new Date(reclaimedAt.getTime() + 1),
      onlyBeforeDispatch: true as const,
    };
    await expect(workerRepository.fail(expiredAssetFailure)).resolves.toBe(
      false,
    );
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toMatchObject({
      status: 'running',
      dispatchStartedAt: reclaimedAt,
    });
    await expect(
      repository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: reclaimedAt,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(true);
  });

  it('interrupts dispatched jobs and expires queued jobs in one sweep update each', async () => {
    const dispatched = makeJob();
    await createOrganization(dispatched.organizationId);
    await repository.create(dispatched);
    await repository.claim({
      jobId: dispatched.jobId,
      now: NOW,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      expireBefore: new Date(NOW.getTime() - 15 * 60_000),
    });
    await repository.markDispatchStarted(
      dispatched.jobId,
      new Date(NOW.getTime() - 60_000),
    );
    const error = {
      code: 'DISPATCH_INTERRUPTED',
      message: 'The grading dispatch was interrupted.',
      retryable: true,
    };
    await expect(
      repository.interruptStaleDispatches({
        startedBefore: NOW,
        error,
        completedAt: NOW,
      }),
    ).resolves.toContainEqual(
      expect.objectContaining({
        jobId: dispatched.jobId,
        status: 'failed',
        error,
      }),
    );
    await expect(
      workerRepository.succeed({
        jobId: dispatched.jobId,
        result: RESULT,
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(dispatched),
      }),
    ).resolves.toBe(false);
    await expect(
      ownership.findOwnedIds(owner(dispatched), 'response', [
        RESULT.meta.response_id,
      ]),
    ).resolves.toEqual([]);
    await expect(
      ownership.findOwnedIds(owner(dispatched), 'part', ['part-result-1']),
    ).resolves.toEqual([]);

    const queued = makeJob({ createdAt: new Date(NOW.getTime() - 900_000) });
    await repository.create(queued);
    await expect(
      repository.expireQueued({
        createdBefore: NOW,
        error: {
          code: 'JOB_EXPIRED',
          message: 'Job expired.',
          retryable: true,
        },
        completedAt: NOW,
      }),
    ).resolves.toContainEqual(
      expect.objectContaining({
        jobId: queued.jobId,
        status: 'failed',
        error: {
          code: 'JOB_EXPIRED',
          message: 'Job expired.',
          retryable: true,
        },
      }),
    );
  });

  it('counts active reservations only for the requested Organization and Environment, across month boundaries', async () => {
    const organizationId = 'org_' + ulid();
    const queued = makeJob({ organizationId, createdAt: NOW });
    const running = makeJob({ organizationId, createdAt: NOW });
    const terminal = makeJob({ organizationId, createdAt: NOW });
    const sandbox = makeJob({
      organizationId,
      environment: 'sandbox',
      createdAt: NOW,
    });
    const otherOrganization = makeJob({ createdAt: NOW });
    // Submitted just before a UTC month boundary, still queued after it.
    const beforeBoundary = makeJob({
      organizationId,
      createdAt: new Date('2026-10-31T23:59:59.000Z'),
    });

    for (const job of [
      queued,
      running,
      terminal,
      sandbox,
      otherOrganization,
      beforeBoundary,
    ]) {
      await repository.create(job);
    }
    await repository.claim({
      jobId: running.jobId,
      now: NOW,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      expireBefore: new Date(NOW.getTime() - 15 * 60_000),
    });
    await expect(
      repository.fail({
        jobId: terminal.jobId,
        error: {
          code: 'JOB_EXPIRED',
          message: 'Job expired.',
          retryable: true,
        },
        completedAt: NOW,
        onlyBeforeDispatch: true,
      }),
    ).resolves.toBe(true);

    await expect(
      repository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(3);
  });

  it('keeps a successful job reserved until metering handoff completes', async () => {
    const organizationId = 'org_' + ulid();
    const job = await createClaimedSucceededJob(organizationId);

    const duringMetering = makeJob({ organizationId });
    await expect(
      repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job: duringMetering,
        monthlyQuota: 1,
        hasQuotaRoom: roomFor(1),
        admit: async (monthlyQuota) => ({
          admitted: monthlyQuota !== null && monthlyQuota > 0,
        }),
      }),
    ).resolves.toEqual({
      created: false,
      existingJobId: duringMetering.jobId,
      inFlightRefused: true,
    });

    await expect(repository.releaseQuotaReservation(job.jobId)).resolves.toBe(
      true,
    );

    const afterMetering = makeJob({ organizationId });
    await expect(
      repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job: afterMetering,
        monthlyQuota: 1,
        hasQuotaRoom: roomFor(1),
        admit: async (monthlyQuota) => ({
          admitted: monthlyQuota !== null && monthlyQuota > 0,
        }),
      }),
    ).resolves.toEqual({ created: true });
  });

  it('passes the full monthly quota to pre-lock graded admission', async () => {
    const organizationId = 'org_' + ulid();
    await createClaimedSucceededJob(organizationId);
    const job = makeJob({ organizationId });
    const admit = jest.fn(async (monthlyQuota: number | null) => ({
      admitted: monthlyQuota !== null && monthlyQuota > 0,
    }));

    await expect(
      repository.createWithAdmission({
        job,
        monthlyQuota: 2,
        backlogRefusal: () => undefined,
        hasQuotaRoom: roomFor(2),
        admit,
      }),
    ).resolves.toEqual({ created: true });

    expect(admit).toHaveBeenCalledWith(2);
  });

  it('stops counting a succeeded job once its meter has charged it, before the release (#1950)', async () => {
    const organizationId = 'org_' + ulid();
    const job = await createClaimedSucceededJob(organizationId);

    const admit = async (monthlyQuota: number | null) => ({
      admitted: monthlyQuota !== null && monthlyQuota > 0,
    });
    const beforeMeter = makeJob({ organizationId });
    await expect(
      repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job: beforeMeter,
        monthlyQuota: 1,
        hasQuotaRoom: roomFor(1),
        admit,
      }),
    ).resolves.toEqual({
      created: false,
      existingJobId: beforeMeter.jobId,
      inFlightRefused: true,
    });

    // The meter increments the live counter before it writes this row, and the
    // release can still fail and wait for the sweep, so admission must see the
    // same remaining quota as if the release had already run.
    await client.orm.public.UsageRecord.create({
      requestId: job.jobId,
      organizationId,
      apiKeyId: 'key_' + ulid(),
      service: 'speaking',
      operation: 'speaking.v2.question-grading',
      environment: 'production',
      outcome: 'success',
      httpStatus: 200,
      billableRequests: 1,
      meteringStatus: 'complete',
      totalMs: 1,
    });
    // Inside the two-minute grace window, so the sweep has not released it.
    await expect(
      repository.releaseSettledQuotaReservations(
        new Date(NOW.getTime() - 119_999),
      ),
    ).resolves.toBe(0);

    const afterMeter = makeJob({ organizationId });
    await expect(
      repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job: afterMeter,
        monthlyQuota: 1,
        hasQuotaRoom: roomFor(1),
        admit,
      }),
    ).resolves.toEqual({ created: true });

    // The release itself changes nothing admission can see: settlement already
    // stopped the double count.
    await expect(repository.releaseQuotaReservation(job.jobId)).resolves.toBe(
      true,
    );
    await expect(
      repository.countInFlight({ organizationId, environment: 'production' }),
    ).resolves.toBe(1);
  });

  it('releases a successful job whose metering handoff never completed once the grace window passes', async () => {
    const organizationId = 'org_' + ulid();
    await createOrganization(organizationId);
    const settled = makeJob({ organizationId });
    const recent = makeJob({ organizationId });
    for (const [job, completedAt] of [
      [settled, new Date(NOW.getTime() - 300_000)],
      [recent, NOW],
    ] as const) {
      await createAndClaimJob(job);
      await repository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt,
        meteringEvidence: meteringEvidenceForJob(job),
      });
    }

    await expect(
      repository.releaseSettledQuotaReservations(
        new Date(NOW.getTime() - 120_000),
      ),
    ).resolves.toBeGreaterThanOrEqual(1);
    await expect(
      repository.countInFlight({ organizationId, environment: 'production' }),
    ).resolves.toBe(1);
    await expect(
      repository.releaseQuotaReservation(settled.jobId),
    ).resolves.toBe(false);
    await expect(
      repository.releaseQuotaReservation(recent.jobId),
    ).resolves.toBe(true);
  });

  it('holds no PostgreSQL transaction or advisory lock while graded admission is waiting', async () => {
    const organizationId = 'org_' + ulid();
    const job = makeJob({ organizationId });
    const release = jest.fn(async () => undefined);
    await repository.create(makeJob({ organizationId }));
    const gate = deferred();
    let announceAdmission = (): void => undefined;
    const admissionStarted = new Promise<void>((done) => {
      announceAdmission = done;
    });

    const submission = repository.createWithAdmission({
      backlogRefusal: () => undefined,
      job,
      monthlyQuota: 1,
      hasQuotaRoom: roomFor(1),
      admit: async () => {
        announceAdmission();
        await gate.promise;
        return { admitted: true, release };
      },
    });
    await admissionStarted;

    await expectNoAdmissionLockDuringAdmission(organizationId);

    gate.resolve();
    await expect(submission).resolves.toMatchObject({
      created: false,
      inFlightRefused: true,
    });
    expect(release).toHaveBeenCalledTimes(1);
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toBeUndefined();
    await expect(
      repository.countInFlight({ organizationId, environment: 'production' }),
    ).resolves.toBe(1);
  });

  it('keeps a quota_unverified admission admitted when the counter cannot be read', async () => {
    const organizationId = 'org_' + ulid();
    const job = makeJob({ organizationId });
    // Admission already let the request through as `quota_unverified`, the
    // fail-open direction of the degraded-mode matrix (ADR-0116). An
    // unreadable counter must not turn that into a 500 under the lock.
    const unreadableCounter = new PostgresSpeakingGradingJobRepository(
      client,
      releaseSandboxDispatchReservations,
      {
        read: async () => {
          throw new AppError({
            code: 'REDIS_UNAVAILABLE',
            message: 'quota counter unreadable',
            retryable: true,
          });
        },
      },
    );

    await expect(
      unreadableCounter.createWithAdmission({
        job,
        monthlyQuota: 5,
        backlogRefusal: () => undefined,
        hasQuotaRoom: roomFor(5),
        admit: async () => ({ admitted: true }),
      }),
    ).resolves.toEqual({ created: true });
    await expect(
      repository.countInFlight({ organizationId, environment: 'production' }),
    ).resolves.toBe(1);
  });

  it('serializes concurrent admission against monthly in-flight quota', async () => {
    const organizationId = 'org_' + ulid();
    const jobs = [makeJob({ organizationId }), makeJob({ organizationId })];

    const results = await Promise.all(
      jobs.map((job) =>
        repository.createWithAdmission({
          backlogRefusal: () => undefined,
          job,
          monthlyQuota: 1,
          hasQuotaRoom: roomFor(1),
          admit: async (monthlyQuota) => ({
            admitted: monthlyQuota !== null && monthlyQuota > 0,
          }),
        }),
      ),
    );

    expect(results.filter((result) => result.created)).toHaveLength(1);
    await expect(
      repository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(1);
  });

  it('gives the late in-flight refusal back when both admissions read the same remaining quota', async () => {
    const organizationId = 'org_' + ulid();
    const jobs = [makeJob({ organizationId }), makeJob({ organizationId })];
    const releases = jobs.map(() => jest.fn(async () => undefined));
    const gate = deferred();
    let admissionsStarted = 0;
    let announceBoth = (): void => undefined;
    const bothAdmitted = new Promise<void>((done) => {
      announceBoth = done;
    });

    const submissions = jobs.map((job, index) => {
      const release = releases[index];
      return repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job,
        monthlyQuota: 1,
        hasQuotaRoom: roomFor(1),
        admit: async () => {
          admissionsStarted += 1;
          if (admissionsStarted === jobs.length) announceBoth();
          await gate.promise;
          return release === undefined
            ? { admitted: true }
            : { admitted: true, release };
        },
      });
    });
    await bothAdmitted;
    gate.resolve();

    const outcomes = await Promise.all(submissions);
    expect(outcomes.filter((outcome) => outcome.created)).toHaveLength(1);
    const loserIndex = outcomes.findIndex(
      (outcome) => !outcome.created && outcome.inFlightRefused === true,
    );
    expect(loserIndex).toBeGreaterThanOrEqual(0);
    expect(releases[loserIndex] ?? jest.fn()).toHaveBeenCalledTimes(1);
    expect(releases[1 - loserIndex] ?? jest.fn()).not.toHaveBeenCalled();
    await expect(
      repository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(1);
  });

  it('recovers an existing job on duplicate idempotency key admission', async () => {
    const organizationId = 'org_' + ulid();
    const idempotencyKey = 'key_' + ulid();
    const firstJob = makeJob({ organizationId, idempotencyKey });

    const first = await repository.createWithAdmission({
      job: firstJob,
      monthlyQuota: 10,
      backlogRefusal: () => undefined,
      hasQuotaRoom: roomFor(10),
      admit: async () => ({ admitted: true }),
    });
    expect(first).toEqual({ created: true });

    const duplicateJob = makeJob({ ...firstJob, jobId: makeJob().jobId });
    const second = await repository.createWithAdmission({
      job: duplicateJob,
      monthlyQuota: 10,
      backlogRefusal: () => undefined,
      hasQuotaRoom: roomFor(10),
      admit: async () => ({ admitted: true }),
    });
    expect(second).toEqual({ created: false, existingJobId: firstJob.jobId });

    await expect(
      repository.findByIdempotencyKey({
        organizationId,
        environment: firstJob.environment,
        endUserId: firstJob.endUserId,
        idempotencyKey,
      }),
    ).resolves.toMatchObject({ jobId: firstJob.jobId });
  });

  it.each([
    { environment: 'production' as const, monthlyQuota: 10 },
    { environment: 'sandbox' as const, monthlyQuota: null },
  ])(
    'refuses a changed body after shared expiry while the $environment job binding remains live',
    async ({ environment, monthlyQuota }) => {
      const organizationId = 'org_' + ulid();
      const idempotencyKey = 'key_' + ulid();
      const firstCreatedAt = new Date('2026-11-01T00:00:00.000Z');
      const firstJob = makeJob({
        organizationId,
        environment,
        quotaTracked: monthlyQuota !== null,
        idempotencyKey,
        createdAt: firstCreatedAt,
      });
      let admissions = 0;
      const submit = (job: ReturnType<typeof makeJob>) =>
        repository.createWithAdmission({
          job,
          monthlyQuota,
          backlogRefusal: () => undefined,
          hasQuotaRoom: roomFor(monthlyQuota),
          admit: async () => {
            admissions += 1;
            return { admitted: true };
          },
        });

      await expect(submit(firstJob)).resolves.toEqual({ created: true });
      const replayAt = new Date(
        firstCreatedAt.getTime() + 24 * 60 * 60 * 1000 - 30_000,
      );
      const changedJob = makeJob({
        organizationId,
        environment,
        quotaTracked: monthlyQuota !== null,
        idempotencyKey,
        createdAt: replayAt,
        audioAssetId: 'aud_01J00000000000000000000002',
      });
      await expect(submit(changedJob)).rejects.toMatchObject({
        code: 'IDEMPOTENCY_CONFLICT',
        httpStatus: 409,
      });
      expect(admissions).toBe(1);
      await expect(
        repository.findByIdempotencyKey({
          organizationId,
          environment: firstJob.environment,
          endUserId: firstJob.endUserId,
          idempotencyKey,
        }),
      ).resolves.toMatchObject({ jobId: firstJob.jobId });
    },
  );

  it('keeps the same end-user idempotency key independent across Sandbox and Production in PostgreSQL (#2402)', async () => {
    const organizationId = 'org_' + ulid();
    const idempotencyKey = 'key_' + ulid();
    const sandboxFirst = makeJob({
      organizationId,
      environment: 'sandbox',
      idempotencyKey,
    });
    const productionSecond = makeJob({
      organizationId,
      environment: 'production',
      endUserId: sandboxFirst.endUserId,
      idempotencyKey,
    });

    await expect(
      repository.createWithAdmission({
        job: sandboxFirst,
        monthlyQuota: null,
        backlogRefusal: () => undefined,
        hasQuotaRoom: roomFor(10),
        admit: async () => ({ admitted: true }),
      }),
    ).resolves.toEqual({ created: true });

    await expect(
      repository.createWithAdmission({
        job: productionSecond,
        monthlyQuota: 10,
        backlogRefusal: () => undefined,
        hasQuotaRoom: roomFor(10),
        admit: async () => ({ admitted: true }),
      }),
    ).resolves.toEqual({ created: true });

    await expect(
      repository.findByIdempotencyKey({
        organizationId,
        environment: 'sandbox',
        endUserId: sandboxFirst.endUserId,
        idempotencyKey,
      }),
    ).resolves.toMatchObject({
      jobId: sandboxFirst.jobId,
      environment: 'sandbox',
    });
    await expect(
      repository.findByIdempotencyKey({
        organizationId,
        environment: 'production',
        endUserId: sandboxFirst.endUserId,
        idempotencyKey,
      }),
    ).resolves.toMatchObject({
      jobId: productionSecond.jobId,
      environment: 'production',
    });

    // Reverse direction: Production first, then Sandbox.
    const reverseKey = 'key_' + ulid();
    const productionFirst = makeJob({
      organizationId,
      environment: 'production',
      idempotencyKey: reverseKey,
    });
    const sandboxSecond = makeJob({
      organizationId,
      environment: 'sandbox',
      endUserId: productionFirst.endUserId,
      idempotencyKey: reverseKey,
    });
    await expect(
      repository.createWithAdmission({
        job: productionFirst,
        monthlyQuota: 10,
        backlogRefusal: () => undefined,
        hasQuotaRoom: roomFor(10),
        admit: async () => ({ admitted: true }),
      }),
    ).resolves.toEqual({ created: true });
    await expect(
      repository.createWithAdmission({
        job: sandboxSecond,
        monthlyQuota: null,
        backlogRefusal: () => undefined,
        hasQuotaRoom: roomFor(10),
        admit: async () => ({ admitted: true }),
      }),
    ).resolves.toEqual({ created: true });
  });

  it('gives an admitted reservation back when the job insert aborts', async () => {
    const organizationId = 'org_' + ulid();
    const release = jest.fn(async () => undefined);
    // `part` outside 1..3 fails the table's CHECK constraint on insert.
    const job = makeJob({
      organizationId,
      request: { part: 9, questionId: 'question-1' },
    });

    await expect(
      repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job,
        monthlyQuota: 5,
        hasQuotaRoom: roomFor(5),
        admit: async () => ({ admitted: true, release }),
      }),
    ).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });

    expect(release).toHaveBeenCalledTimes(1);
    await expect(
      repository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(0);
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toBeUndefined();
  });

  it('gives a Sandbox reservation back when the job insert aborts', async () => {
    const organizationId = 'org_' + ulid();
    const release = jest.fn(async () => undefined);
    const job = makeJob({
      organizationId,
      environment: 'sandbox',
      request: { part: 9, questionId: 'question-1' },
    });

    await expect(
      repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job,
        monthlyQuota: null,
        hasQuotaRoom: roomFor(null),
        admit: async () => ({ admitted: true, release }),
      }),
    ).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });

    expect(release).toHaveBeenCalledTimes(1);
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toBeUndefined();
  });

  it('stops waiting on a timed-out Redis admission without a job or reservation', async () => {
    const organizationId = 'org_' + ulid();
    const job = makeJob({ organizationId });
    // real-timer-ok: models the gateway's 400 ms Redis command timeout, which
    // bounds admission now that no transaction spans the call.
    const redisTimeout = () =>
      new Promise<void>((resolve) => setTimeout(resolve, 20));

    await expect(
      repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job,
        monthlyQuota: 5,
        hasQuotaRoom: roomFor(5),
        admit: async () => {
          await redisTimeout();
          throw new AppError({
            code: 'REDIS_UNAVAILABLE',
            message: 'graded admission timed out',
            retryable: true,
          });
        },
      }),
    ).rejects.toMatchObject({ code: 'REDIS_UNAVAILABLE' });

    await expect(
      repository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(0);
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toBeUndefined();
  });

  it.each([
    { name: 'graded', environment: 'production' as const, monthlyQuota: 10 },
    { name: 'Sandbox', environment: 'sandbox' as const, monthlyQuota: null },
  ])(
    'gives the losing admission back when another insert wins before the $name insert',
    async ({ environment, monthlyQuota }) => {
      const organizationId = 'org_' + ulid();
      const idempotencyKey = 'key_' + ulid();
      let releases = 0;
      const jobOverrides = {
        organizationId,
        environment,
        idempotencyKey,
        quotaTracked: monthlyQuota !== null,
      };
      const winnerJob = makeJob(jobOverrides);
      const duplicateJob = makeJob({ ...winnerJob, jobId: makeJob().jobId });
      const outcome = await repository.createWithAdmission({
        backlogRefusal: () => undefined,
        job: duplicateJob,
        monthlyQuota,
        hasQuotaRoom: roomFor(monthlyQuota),
        admit: async () => {
          await repository.create(winnerJob);
          return {
            admitted: true,
            release: async () => {
              releases += 1;
            },
          };
        },
      });

      expect(outcome).toEqual({
        created: false,
        existingJobId: winnerJob.jobId,
      });
      expect(releases).toBe(1);
      await expect(
        repository.findByIdempotencyKey({
          organizationId,
          environment: winnerJob.environment,
          endUserId: winnerJob.endUserId,
          idempotencyKey,
        }),
      ).resolves.toMatchObject({ jobId: winnerJob.jobId });
      await expect(
        repository.countInFlight({ organizationId, environment }),
      ).resolves.toBe(monthlyQuota === null ? 0 : 1);
    },
  );

  it('creates a new job when the idempotency key binding is past 24 hours', async () => {
    const organizationId = 'org_' + ulid();
    const idempotencyKey = 'key_' + ulid();
    const firstCreatedAt = new Date('2026-11-01T00:00:00.000Z');
    const firstJob = makeJob({
      organizationId,
      idempotencyKey,
      createdAt: firstCreatedAt,
    });

    const first = await repository.createWithAdmission({
      job: firstJob,
      monthlyQuota: 10,
      backlogRefusal: () => undefined,
      hasQuotaRoom: roomFor(10),
      admit: async () => ({ admitted: true }),
    });
    expect(first).toEqual({ created: true });

    const secondCreatedAt = new Date('2026-11-02T01:00:00.000Z'); // 25 hours later
    const secondJob = makeJob({
      organizationId,
      idempotencyKey,
      createdAt: secondCreatedAt,
    });
    const second = await repository.createWithAdmission({
      backlogRefusal: () => undefined,
      job: secondJob,
      monthlyQuota: 10,
      hasQuotaRoom: roomFor(10),
      admit: async () => ({ admitted: true }),
    });
    expect(second).toEqual({ created: true });

    await expect(
      repository.findByIdempotencyKey({
        organizationId,
        environment: secondJob.environment,
        endUserId: secondJob.endUserId,
        idempotencyKey,
      }),
    ).resolves.toMatchObject({ jobId: secondJob.jobId });
  });

  it('stores a successful result and refuses to fail a terminal job', async () => {
    const job = makeJob();
    await createOrganization(job.organizationId);
    await repository.create(job);
    await repository.claim({
      jobId: job.jobId,
      now: NOW,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      expireBefore: new Date(NOW.getTime() - 15 * 60_000),
    });

    await expect(
      repository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(true);
    await expect(
      repository.fail({
        jobId: job.jobId,
        error: {
          code: 'JOB_EXPIRED',
          message: 'Job expired.',
          retryable: true,
        },
        completedAt: NOW,
      }),
    ).resolves.toBe(false);
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toMatchObject({
      identityMode: 'signed_assertion',
      status: 'succeeded',
      result: RESULT,
    });
  });

  it('deletes jobs older than the retention cutoff', async () => {
    const job = makeJob({ createdAt: new Date('2000-01-01T00:00:00.000Z') });
    await repository.create(job);

    await expect(
      repository.deleteCreatedBefore(new Date('2001-01-01T00:00:00.000Z')),
    ).resolves.toBeGreaterThanOrEqual(1);
    await expect(
      repository.findOwned(owner(job), job.jobId),
    ).resolves.toBeUndefined();
  });

  it('erases only one Organization and End-User across environment values', async () => {
    const organizationId = 'org_' + ulid();
    const endUserId = 'learner-shared';
    const production = makeJob({ organizationId, endUserId });
    const sandbox = makeJob({
      organizationId,
      endUserId,
      environment: 'sandbox',
    });
    const sameUserOtherOrganization = makeJob({
      organizationId: 'org_' + ulid(),
      endUserId,
      environment: 'sandbox',
    });
    const otherUserSameOrganization = makeJob({
      organizationId,
      endUserId: 'learner-other',
    });
    await Promise.all(
      [
        production,
        sandbox,
        sameUserOtherOrganization,
        otherUserSameOrganization,
      ].map((job) => repository.create(job)),
    );

    const subject = { organizationId, endUserId };
    await expect(repository.eraseByEndUser(subject, 500)).resolves.toBe(2);
    await expect(repository.eraseByEndUser(subject, 500)).resolves.toBe(0);
    await expect(
      repository.findOwned(owner(production), production.jobId),
    ).resolves.toBeUndefined();
    await expect(
      repository.findOwned(owner(sandbox), sandbox.jobId),
    ).resolves.toBeUndefined();
    await expect(
      repository.findOwned(
        owner(sameUserOtherOrganization),
        sameUserOtherOrganization.jobId,
      ),
    ).resolves.toMatchObject({ jobId: sameUserOtherOrganization.jobId });
    await expect(
      repository.findOwned(
        owner(otherUserSameOrganization),
        otherUserSameOrganization.jobId,
      ),
    ).resolves.toMatchObject({ jobId: otherUserSameOrganization.jobId });
  });

  it('stops a claimed worker from dispatching or restoring a job erased first', async () => {
    const job = makeJob();
    await repository.create(job);
    await claimJobForWorker(job);

    await expect(
      repository.eraseByEndUser(
        {
          organizationId: job.organizationId,
          endUserId: job.endUserId,
        },
        500,
      ),
    ).resolves.toBe(1);
    await expect(
      workerRepository.markDispatchStarted(job.jobId, NOW),
    ).resolves.toBe(false);
    await expect(
      workerRepository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(false);
    await expect(
      workerRepository.findOwned(owner(job), job.jobId),
    ).resolves.toBeUndefined();
  });

  it('releases only the erased Sandbox jobs that never marked dispatch', async () => {
    const organizationId = 'org_' + ulid();
    const queued = makeJob({ organizationId, environment: 'sandbox' });
    const claimed = makeJob({ organizationId, environment: 'sandbox' });
    const dispatched = makeJob({ organizationId, environment: 'sandbox' });
    const otherUser = makeJob({
      organizationId,
      environment: 'sandbox',
      endUserId: 'learner-other',
    });
    const jobs = [queued, claimed, dispatched, otherUser];
    await Promise.all(jobs.map((job) => repository.create(job)));
    await client.orm.public.SandboxDispatchReservation.createAll(
      jobs.map(({ jobId }) => ({
        requestId: jobId,
        organizationId,
        monthStart: '2026-11-01',
      })),
    );
    await claimJobForWorker(claimed);
    await claimJobForWorker(dispatched);
    await expect(
      workerRepository.markDispatchStarted(dispatched.jobId, NOW),
    ).resolves.toBe(true);

    await expect(repository.eraseByEndUser(owner(queued), 500)).resolves.toBe(
      3,
    );
    await expect(repository.eraseByEndUser(owner(queued), 500)).resolves.toBe(
      0,
    );
    const reservations =
      await client.orm.public.SandboxDispatchReservation.where((f) =>
        f.organizationId.eq(organizationId),
      ).all();
    const state = Object.fromEntries(
      reservations.map(({ requestId, status, releasedAt }) => [
        requestId,
        { status, released: releasedAt !== null },
      ]),
    );
    expect(state).toEqual({
      [queued.jobId]: { status: 'released', released: true },
      [claimed.jobId]: { status: 'released', released: true },
      [dispatched.jobId]: { status: 'reserved', released: false },
      [otherUser.jobId]: { status: 'reserved', released: false },
    });
  });

  it('does not recreate an erased job when an already-dispatched worker succeeds', async () => {
    const job = makeJob();
    await repository.create(job);
    await claimJobForWorker(job);
    await expect(
      workerRepository.markDispatchStarted(job.jobId, NOW),
    ).resolves.toBe(true);

    await expect(
      repository.eraseByEndUser(
        {
          organizationId: job.organizationId,
          endUserId: job.endUserId,
        },
        500,
      ),
    ).resolves.toBe(1);
    await expect(
      workerRepository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: NOW,
        meteringEvidence: meteringEvidenceForJob(job),
      }),
    ).resolves.toBe(false);
    await expect(
      workerRepository.findOwned(owner(job), job.jobId),
    ).resolves.toBeUndefined();
    await expect(
      ownership.countByEndUser({
        organizationId: job.organizationId,
        endUserId: job.endUserId,
      }),
    ).resolves.toBe(0);
  });
});
