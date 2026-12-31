import { executeRaw } from '@/modules/persistence/persistence.module';
import type Redis from 'ioredis';
import { Pool } from 'pg';
import { ulid } from 'ulid';

import { RedisGradedAdmission } from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { admitGradedRequest } from '@/modules/gateway/graded-request/application/admit-graded-request';
import { ORGANIZATION_RETRY_BUDGET_POLICY } from '@/modules/gateway/graded-request/application/retry-budget-policy';
import { createRedisGatewayClient } from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import type {
  MeteringFinalizeInput,
  MeteringStatus,
} from '@/modules/metering/public/metering-finalizer';
import { quotaKeyForMonth } from '@/modules/metering/quota/application/quota-key';
import { quotaPeriod } from '@/modules/metering/quota/application/quota-period';
import { createRedisMeteringClient } from '@/modules/metering/quota/infrastructure/redis-metering.client';
import { RedisQuotaCounter } from '@/modules/metering/quota/infrastructure/redis-quota-counter';
import { MeteringService } from '@/modules/metering/usage-recording/application/metering.service';
import type {
  UsageRecord,
  UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { PostgresUsageRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage.repository';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { hasSpeakingQuotaRoom } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';

import {
  meteringEvidenceForJob,
  speakingResult,
} from '../../support/speaking/speaking-grading-jobs.fixtures';
import {
  sandboxTestRedisUrl,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { openFlushedSandboxRedis } from '../shared/fixtures/flushed-sandbox-redis';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const QUOTA_RESERVATION_GRACE_MS = 120_000;
const SETTLEMENT_LOCK_OBSERVATION_TIMEOUT_MS = 3_000;
const submitClient = createFixturePrismaClient(
  testDatabaseUrl(),
  undefined,
  'speaking-submit',
);
const workerClient = createFixturePrismaClient(
  testDatabaseUrl(),
  undefined,
  'speaking-worker',
);
const observerPool = new Pool({
  connectionString: testDatabaseUrl(),
  application_name: 'speaking-settlement-observer',
  max: 2,
});
const redisMeteringClient = createRedisMeteringClient(sandboxTestRedisUrl());
const redisGatewayClient = createRedisGatewayClient(sandboxTestRedisUrl());
if (redisMeteringClient === undefined || redisGatewayClient === undefined) {
  throw new Error('Speaking quota settlement test requires Redis');
}
const quotaCounter = new RedisQuotaCounter(redisMeteringClient, () => NOW);
const gradedAdmission = new RedisGradedAdmission(
  redisGatewayClient,
  () => NOW.getTime(),
  () => 0,
  undefined,
  quotaCounter,
);
const submitRepository = new PostgresSpeakingGradingJobRepository(
  submitClient,
  releaseSandboxDispatchReservations,
  quotaCounter,
);
const workerRepository = new PostgresSpeakingGradingJobRepository(
  workerClient,
  releaseSandboxDispatchReservations,
  quotaCounter,
);
let sandboxRedis: Redis | undefined;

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

function makeJob(organizationId: string): NewSpeakingGradingJob {
  return {
    jobId: `sgj_${ulid()}`,
    organizationId,
    endUserId: 'learner-1',
    environment: 'production',
    identityMode: 'signed_assertion',
    apiKeyId: `key_${ulid()}`,
    maxConcurrent: 3,
    quotaTracked: true,
    quotaUnverified: false,
    audioAssetId: `aud_${ulid()}`,
    request: { part: 1, questionId: 'question-1' },
    createdAt: NOW,
  };
}

async function createOrganization(organizationId: string): Promise<void> {
  await executeRaw(
    submitClient,
    `INSERT INTO organizations (id, name, status) VALUES ($1, $2, 'active')
     ON CONFLICT DO NOTHING`,
    [organizationId, 'Speaking quota settlement test'],
  );
}

async function seedQuotaCounter(organizationId: string): Promise<void> {
  if (sandboxRedis === undefined) throw new Error('Test Redis is not ready');
  await sandboxRedis.set(
    quotaKeyForMonth(organizationId, quotaPeriod(NOW).key),
    '0',
  );
}

async function createSucceededJob(
  organizationId: string,
): Promise<NewSpeakingGradingJob> {
  await createOrganization(organizationId);
  const job = makeJob(organizationId);
  await workerRepository.create(job);
  await workerRepository.claim({
    jobId: job.jobId,
    now: NOW,
    leaseExpiresAt: new Date(NOW.getTime() + 60_000),
    expireBefore: new Date(NOW.getTime() - 900_000),
  });
  await workerRepository.markDispatchStarted(job.jobId, NOW);
  await workerRepository.succeed({
    jobId: job.jobId,
    result: speakingResult(),
    completedAt: NOW,
    meteringEvidence: meteringEvidenceForJob(job),
  });
  return job;
}

async function admitProbe(
  organizationId: string,
  monthlyQuota: number,
): Promise<boolean> {
  const job = makeJob(organizationId);
  const outcome = await submitRepository.createWithAdmission({
    job,
    monthlyQuota,
    backlogRefusal: () => undefined,
    hasQuotaRoom: (inFlight, monthlyUsage) =>
      hasSpeakingQuotaRoom(inFlight, monthlyQuota, monthlyUsage),
    admit: async (quota) => {
      const decision = await admitGradedRequest(gradedAdmission, {
        apiKeyId: `key_${ulid()}`,
        rateLimitRpm: 100,
        organizationId,
        requestId: job.jobId,
        operation: 'speaking.v2.question-grading',
        environment: 'production',
        monthlyRequestQuota: quota,
        hardStopOnQuota: true,
      });
      return { admitted: decision.stage === 'admitted' };
    },
  });
  if (outcome.created) {
    await submitRepository.fail({
      jobId: job.jobId,
      error: { code: 'JOB_EXPIRED', message: 'test cleanup', retryable: false },
      completedAt: NOW,
    });
  }
  return outcome.created;
}

function meteringFinalizer(repository: UsageRepositoryPort): MeteringService {
  return new MeteringService(repository, undefined, quotaCounter);
}

async function finalizeSuccessfulUsage(
  finalizer: MeteringService,
  job: NewSpeakingGradingJob,
): Promise<MeteringStatus | undefined> {
  let status: MeteringStatus | undefined;
  await finalizer.finalize({
    requestId: job.jobId,
    organizationId: job.organizationId,
    apiKeyId: job.apiKeyId,
    actorId: job.endUserId,
    operation: 'speaking.v2.question-grading',
    environment: 'production',
    outcome: 'success',
    httpStatus: 200,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    totalMs: 1,
    modelCalled: true,
    quotaTracked: true,
    occurredAt: NOW,
    onRecordResolved: (written) => {
      status = written;
    },
  } satisfies MeteringFinalizeInput);
  return status;
}

class ControlledUsageRepository implements UsageRepositoryPort {
  readonly started = deferred();
  readonly releaseWrite = deferred();
  readonly inserted = deferred();
  fail = false;
  hold = false;

  constructor(private readonly repository: UsageRepositoryPort) {}

  async insert(record: UsageRecord): Promise<void> {
    this.started.resolve();
    if (this.hold) await this.releaseWrite.promise;
    if (this.fail) {
      this.inserted.resolve();
      throw new Error('simulated usage write failure');
    }
    try {
      await this.repository.insert(record);
    } finally {
      this.inserted.resolve();
    }
  }
}

async function waitForSettlementBlock(): Promise<void> {
  const transaction = await observerPool.query<{ readonly pid: number }>(
    `SELECT pid FROM pg_stat_activity
     WHERE application_name = 'speaking-worker'
       AND state = 'idle in transaction'
     LIMIT 1`,
  );
  const holderPid = transaction.rows[0]?.pid;
  if (holderPid === undefined) throw new Error('Settlement lock is not held');
  // real-timer-ok: wait for PostgreSQL to prove admission is blocked on settlement.
  await waitForBlockedBy(
    observerPool,
    holderPid,
    SETTLEMENT_LOCK_OBSERVATION_TIMEOUT_MS,
  );
}

function releaseAtGraceElapsed(elapsedMs: number): Promise<number> {
  return workerRepository.releaseSettledQuotaReservations(
    new Date(NOW.getTime() + elapsedMs - QUOTA_RESERVATION_GRACE_MS),
  );
}

async function holdUsageWriteForAdmission(
  job: NewSpeakingGradingJob,
  quota: number,
) {
  const writer = new ControlledUsageRepository(
    new PostgresUsageRepository(workerClient),
  );
  writer.hold = true;
  const finalizer = meteringFinalizer(writer);
  let during: Promise<boolean> | undefined;
  const settlement = workerRepository.settleQuotaReservation({
    jobId: job.jobId,
    organizationId: job.organizationId,
    settle: async () => {
      if (quota > 1) {
        // Admission does DB preflight and Redis work before reaching this lock.
        during = admitProbe(job.organizationId, quota);
        void during.catch(() => undefined);
        await waitForSettlementBlock();
      }
      return finalizeSuccessfulUsage(finalizer, job);
    },
  });
  try {
    await Promise.race([
      writer.started.promise,
      settlement.then(
        () => {
          throw new Error(
            'Settlement completed before the usage write started',
          );
        },
        (error: unknown) => {
          throw error;
        },
      ),
    ]);
    await expect(
      quotaCounter.read({
        organizationId: job.organizationId,
        occurredAt: NOW,
      }),
    ).resolves.toBe(1);
    const admissionDuring = during ?? admitProbe(job.organizationId, quota);
    during = admissionDuring;
    void admissionDuring.catch(() => undefined);
    return { writer, settlement, during: admissionDuring };
  } catch (error) {
    writer.releaseWrite.resolve();
    await Promise.allSettled([
      settlement,
      ...(during === undefined ? [] : [during]),
    ]);
    throw error;
  }
}

beforeAll(async () => {
  sandboxRedis = await openFlushedSandboxRedis();
});

afterAll(async () => {
  await sandboxRedis?.quit();
  await submitClient.close();
  await workerClient.close();
  await observerPool.end();
  await redisMeteringClient.quit();
  await redisGatewayClient.quit();
});

describe('Speaking quota settlement', () => {
  it.each([
    { quota: 1, admitted: false },
    { quota: 2, admitted: true },
  ])(
    'serializes admission before, during, and after settlement at quota $quota',
    async ({ quota, admitted }) => {
      const organizationId = `org_${ulid()}`;
      await seedQuotaCounter(organizationId);
      const job = await createSucceededJob(organizationId);

      expect(await admitProbe(organizationId, quota)).toBe(admitted);

      const { writer, settlement, during } = await holdUsageWriteForAdmission(
        job,
        quota,
      );

      writer.releaseWrite.resolve();
      await settlement;
      expect(await during).toBe(admitted);
      expect(await admitProbe(organizationId, quota)).toBe(admitted);
      await writer.inserted.promise;
    },
  );

  it('keeps the last slot available through the grace window after a failed reservation settlement', async () => {
    const organizationId = `org_${ulid()}`;
    await seedQuotaCounter(organizationId);
    const job = await createSucceededJob(organizationId);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(false);
    const finalizer = meteringFinalizer(
      new PostgresUsageRepository(workerClient),
    );

    await expect(
      workerRepository.settleQuotaReservation({
        jobId: job.jobId,
        organizationId,
        settle: async () => {
          await finalizeSuccessfulUsage(finalizer, job);
          throw new Error('simulated reservation update failure');
        },
      }),
    ).rejects.toThrow('Speaking grading job store is unavailable');

    await expect(
      workerRepository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(0);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    await expect(releaseAtGraceElapsed(119_999)).resolves.toBe(0);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(false);
    await expect(releaseAtGraceElapsed(120_000)).resolves.toBe(0);
    // The sweep releases every settled reservation older than the cutoff, and
    // other suites share this database, so their jobs can be in the count. This
    // job must be among them: the count is at least one, and it was zero before
    // the grace window passed.
    await expect(
      releaseAtGraceElapsed(120_001),
    ).resolves.toBeGreaterThanOrEqual(1);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(false);
  });

  it('does not double count a successful increment when the usage write times out during the grace window', async () => {
    const organizationId = `org_${ulid()}`;
    await seedQuotaCounter(organizationId);
    const job = await createSucceededJob(organizationId);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(false);
    const { writer, settlement, during } = await holdUsageWriteForAdmission(
      job,
      2,
    );
    // real-timer-ok: Metering's 100 ms deadline must elapse while the real
    // usage write stays held, because that deadline is the behaviour under test.
    await settlement;
    expect(await during).toBe(true);
    await expect(releaseAtGraceElapsed(119_999)).resolves.toBe(0);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(false);

    writer.releaseWrite.resolve();
    await writer.inserted.promise;
    await expect(releaseAtGraceElapsed(120_000)).resolves.toBe(0);
    await expect(releaseAtGraceElapsed(120_001)).resolves.toBe(0);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(false);
  }, 10_000);

  it('releases a counted unit when the usage write fails, so a retry counts once (#918)', async () => {
    const organizationId = `org_${ulid()}`;
    await seedQuotaCounter(organizationId);
    const job = await createSucceededJob(organizationId);
    const writer = new ControlledUsageRepository(
      new PostgresUsageRepository(workerClient),
    );
    writer.fail = true;
    const finalizer = meteringFinalizer(writer);

    await expect(
      workerRepository.settleQuotaReservation({
        jobId: job.jobId,
        organizationId,
        settle: () => finalizeSuccessfulUsage(finalizer, job),
      }),
    ).resolves.toBeUndefined();
    await writer.inserted.promise;
    await expect(
      quotaCounter.read({ organizationId, occurredAt: NOW }),
    ).resolves.toBe(0);
    await expect(
      workerRepository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(0);

    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(true);
    await expect(releaseAtGraceElapsed(119_999)).resolves.toBe(0);
    expect(await admitProbe(organizationId, 2)).toBe(true);
    expect(await admitProbe(organizationId, 1)).toBe(true);
    await expect(releaseAtGraceElapsed(120_001)).resolves.toBe(0);

    // The completed spend claim was released with the failed write, so a
    // retry with a healthy usage repository counts the request exactly once.
    await finalizeSuccessfulUsage(
      meteringFinalizer(new PostgresUsageRepository(workerClient)),
      job,
    );
    await expect(
      quotaCounter.read({ organizationId, occurredAt: NOW }),
    ).resolves.toBe(1);
    expect(await admitProbe(organizationId, 1)).toBe(false);
  });

  it('keeps a reservation when metering reports quota_unverified', async () => {
    const organizationId = `org_${ulid()}`;
    await seedQuotaCounter(organizationId);
    const job = await createSucceededJob(organizationId);

    await expect(
      workerRepository.settleQuotaReservation({
        jobId: job.jobId,
        organizationId,
        settle: async () => 'quota_unverified',
      }),
    ).resolves.toBeUndefined();
    await expect(
      workerRepository.countInFlight({
        organizationId,
        environment: 'production',
      }),
    ).resolves.toBe(1);
  });

  it('marks admission and finalization unverified for the same corrupt counter', async () => {
    if (sandboxRedis === undefined) throw new Error('Test Redis is not ready');
    const organizationId = `org_${ulid()}`;
    await createOrganization(organizationId);
    const key = quotaKeyForMonth(organizationId, quotaPeriod(NOW).key);
    await sandboxRedis.set(key, 'not-a-number');
    const job = makeJob(organizationId);

    await expect(
      gradedAdmission.consume({
        apiKeyId: job.apiKeyId,
        rateLimitRpm: 100,
        organizationId,
        requestId: job.jobId,
        operation: 'speaking.v2.question-grading',
        environment: 'production',
        monthlyRequestQuota: 1,
        hardStopOnQuota: false,
        retryBudgetPolicy: ORGANIZATION_RETRY_BUDGET_POLICY,
      }),
    ).resolves.toMatchObject({
      stage: 'admitted',
      quotaUnverified: true,
    });
    await expect(
      finalizeSuccessfulUsage(
        meteringFinalizer(new PostgresUsageRepository(workerClient)),
        job,
      ),
    ).resolves.toBe('quota_unverified');
    await expect(sandboxRedis.get(key)).resolves.toBe('not-a-number');
  });
});
