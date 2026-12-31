import {
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import { ulid } from 'ulid';

import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { interceptStatements } from '@/modules/persistence/testing/query-fake-client';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import {
  type SpeakingGradingJobBacklogBounds,
  speakingGradingJobBacklogRefusal,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type { SpeakingGradingJobRepositoryPort } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { sandboxBudgetFixture } from '../shared/fixtures/sandbox-budget.fixture';

const client = createFixturePrismaClient(
  testDatabaseUrl(),
  undefined,
  'speaking-bound-submit',
);
const otherClient = createFixturePrismaClient(
  testDatabaseUrl(),
  undefined,
  'speaking-bound-other',
);
const observer = createTestPool();
const repository = new PostgresSpeakingGradingJobRepository(
  client,
  releaseSandboxDispatchReservations,
  { read: async () => 0 },
);
const otherRepository = new PostgresSpeakingGradingJobRepository(
  otherClient,
  releaseSandboxDispatchReservations,
  { read: async () => 0 },
);
const NOW = new Date('2026-12-04T12:00:00.000Z');
const budget = sandboxBudgetFixture(client, () => NOW);
const BOUNDS = {
  organizationLimit: 6,
  environmentLimit: 12,
  durationEstimateSeconds: 300,
};

function job(
  overrides: Partial<NewSpeakingGradingJob> = {},
): NewSpeakingGradingJob {
  return {
    jobId: 'sgj_' + ulid(),
    organizationId: 'org_' + ulid(),
    endUserId: 'learner',
    environment: 'production',
    identityMode: 'declared_id',
    apiKeyId: 'key_' + ulid(),
    maxConcurrent: 2,
    quotaTracked: true,
    quotaUnverified: false,
    audioAssetId: 'aud_' + ulid(),
    request: { part: 1, questionId: 'question-1' },
    createdAt: NOW,
    ...overrides,
  };
}

function admissionInput(
  newJob: NewSpeakingGradingJob,
  bounds: SpeakingGradingJobBacklogBounds = BOUNDS,
  monthlyQuota: number | null = null,
): Parameters<SpeakingGradingJobRepositoryPort['createWithAdmission']>[0] {
  return {
    job: newJob,
    monthlyQuota,
    hasQuotaRoom: (count, usage) =>
      monthlyQuota === null || count + usage < monthlyQuota,
    backlogRefusal: (backlog) =>
      speakingGradingJobBacklogRefusal(backlog, bounds, NOW),
    admit: async () => ({ admitted: true }),
  };
}

function twoAdmissionsBarrier(): () => Promise<void> {
  let arrivals = 0;
  let release = (): void => undefined;
  const bothAdmitted = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    if (++arrivals === 2) release();
    await bothAdmitted;
  };
}

beforeEach(async () => {
  await executeRaw(
    client,
    'TRUNCATE speaking_grading_jobs, sandbox_dispatch_reservations, sandbox_allowance_overrides, sandbox_allowance_defaults',
    [],
  );
  await executeRaw(
    client,
    "INSERT INTO sandbox_allowance_defaults (month_start, allowance) VALUES (DATE '2026-12-01', 20)",
    [],
  );
});
afterAll(async () => {
  await Promise.all([client.close(), otherClient.close(), observer.end()]);
});

it.each([
  { environment: 'production', monthlyQuota: 100 },
  { environment: 'production', monthlyQuota: null },
  { environment: 'sandbox', monthlyQuota: null },
] as const)(
  'shares the Organization bound across keys and learners in $environment with quota $monthlyQuota',
  async ({ environment, monthlyQuota }) => {
    const first = job({
      environment,
      quotaTracked: environment !== 'sandbox' && monthlyQuota !== null,
    });
    const jobs = [
      first,
      job({
        ...first,
        jobId: 'sgj_' + ulid(),
        apiKeyId: 'other-key',
        endUserId: 'other-learner',
      }),
    ];
    const waitForBoth = twoAdmissionsBarrier();
    const outcomes = await Promise.allSettled(
      [repository, otherRepository].map((store, index) => {
        const candidate = jobs[index]!;
        return store.createWithAdmission({
          ...admissionInput(
            candidate,
            { ...BOUNDS, organizationLimit: 1 },
            monthlyQuota,
          ),
          admit: async () => {
            await waitForBoth();
            return { admitted: true };
          },
        });
      }),
    );
    expect(
      outcomes.filter((outcome) => outcome.status === 'fulfilled'),
    ).toHaveLength(1);
    const rejected = outcomes.filter(
      (outcome) => outcome.status === 'rejected',
    );
    expect(rejected[0]?.reason).toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 120_000,
    });
    const stored = await queryRawRows<{
      count: string;
      reservations: string;
    }>(
      client,
      'SELECT count(*) AS count, count(*) FILTER (WHERE quota_reservation_active) AS reservations FROM speaking_grading_jobs',
      [],
      { count: 'pg/int8@1', reservations: 'pg/int8@1' },
    );
    expect(stored).toEqual([
      { count: '1', reservations: first.quotaTracked ? '1' : '0' },
    ]);
  },
);

it('accepts only one of two Organizations competing for the last Environment place and compensates its durable Sandbox reservation', async () => {
  const jobs = [
    job({ environment: 'sandbox', quotaTracked: false }),
    job({ environment: 'sandbox', quotaTracked: false }),
  ];
  for (const candidate of jobs) {
    await executeRaw(
      client,
      "INSERT INTO organizations (id, name, status, entitlements) VALUES ($1, 'Speaking bounds test', 'active', ARRAY['sandbox_standing'])",
      [candidate.organizationId],
    );
  }
  const waitForBoth = twoAdmissionsBarrier();
  const outcomes = await Promise.allSettled(
    [repository, otherRepository].map((store, index) => {
      const candidate = jobs[index]!;
      return store.createWithAdmission({
        ...admissionInput(candidate, { ...BOUNDS, environmentLimit: 1 }),
        admit: async () => {
          expect(
            await budget.reserve({
              organizationId: candidate.organizationId,
              requestId: candidate.jobId,
            }),
          ).toBe(true);
          await waitForBoth();
          return {
            admitted: true,
            release: () =>
              budget.release(candidate.organizationId, candidate.jobId),
          };
        },
      });
    }),
  );
  expect(
    outcomes.filter((outcome) => outcome.status === 'fulfilled'),
  ).toHaveLength(1);
  const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
  expect(rejected[0]?.reason).toMatchObject({
    code: 'RATE_LIMITED',
    retryable: true,
  });
  const accepted = await queryRawRows<{ jobId: string }>(
    client,
    'SELECT job_id AS "jobId" FROM speaking_grading_jobs',
    [],
    { jobId: 'pg/text@1' },
  );
  expect(accepted).toHaveLength(1);
  const reservations = await queryRawRows<{
    requestId: string;
    status: string;
  }>(
    client,
    'SELECT request_id AS "requestId", status FROM sandbox_dispatch_reservations',
    [],
    { requestId: 'pg/text@1', status: 'pg/text@1' },
  );
  expect(reservations).toHaveLength(2);
  expect(reservations.filter((row) => row.status === 'reserved')).toEqual([
    { requestId: accepted[0]!.jobId, status: 'reserved' },
  ]);
  expect(reservations.filter((row) => row.status === 'released')).toHaveLength(
    1,
  );
});

it('counts stale queued and running rows, infers retry time from the claim, and leaves lifecycle and quota intact', async () => {
  const queued = job({ createdAt: new Date(NOW.getTime() - 20 * 60_000) });
  const running = job({
    organizationId: queued.organizationId,
    createdAt: new Date(NOW.getTime() - 250_000),
  });
  await repository.create(queued);
  await repository.create(running);
  await repository.claim({
    jobId: running.jobId,
    now: new Date(NOW.getTime() - 220_100),
    leaseExpiresAt: new Date(NOW.getTime() - 100_100),
    expireBefore: new Date(NOW.getTime() - 900_000),
  });
  const candidate = job({
    organizationId: queued.organizationId,
    endUserId: 'other-learner',
  });
  const admit = jest.fn(async () => ({ admitted: true as const }));
  await expect(
    repository.createWithAdmission({
      ...admissionInput(candidate, { ...BOUNDS, organizationLimit: 2 }),
      admit,
    }),
  ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 80_000 });
  expect(admit).toHaveBeenCalledWith(null, true);
  await expect(
    repository.findOwned(queued, queued.jobId),
  ).resolves.toMatchObject({ status: 'queued' });
  await expect(
    repository.findOwned(running, running.jobId),
  ).resolves.toMatchObject({ status: 'running' });
  await expect(repository.countInFlight(queued)).resolves.toBe(2);
});

it('excludes terminal rows with outstanding quota and isolates the Environment', async () => {
  const completed = job();
  const failed = job({ organizationId: completed.organizationId });
  const sandbox = job({
    organizationId: completed.organizationId,
    environment: 'sandbox',
  });
  for (const candidate of [completed, failed, sandbox])
    await repository.create(candidate);
  await executeRaw(
    client,
    "UPDATE speaking_grading_jobs SET status = 'succeeded', completed_at = $2 WHERE job_id = $1",
    [completed.jobId, NOW],
  );
  await repository.fail({
    jobId: failed.jobId,
    error: { code: 'JOB_EXPIRED', message: 'expired', retryable: true },
    completedAt: NOW,
  });
  const next = job({ organizationId: completed.organizationId });
  await expect(
    repository.createWithAdmission(
      admissionInput(next, {
        ...BOUNDS,
        organizationLimit: 1,
        environmentLimit: 1,
      }),
    ),
  ).resolves.toEqual({ created: true });
  await expect(repository.countInFlight(next)).resolves.toBe(2);
});

it.each(['organizationLimit', 'environmentLimit'] as const)(
  'preserves accepted work when %s is lowered and admits again after settlement',
  async (limit) => {
    const first = job();
    await repository.create(first);
    const candidate = job({ organizationId: first.organizationId });
    const bounds = { ...BOUNDS, [limit]: 1 };
    await expect(
      repository.createWithAdmission(admissionInput(candidate, bounds)),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    bounds[limit] = 0;
    await expect(
      repository.createWithAdmission(admissionInput(candidate, bounds)),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(
      repository.findOwned(first, first.jobId),
    ).resolves.toMatchObject({
      status: 'queued',
    });
    await expect(repository.countInFlight(first)).resolves.toBe(1);
    bounds[limit] = 1;
    await repository.fail({
      jobId: first.jobId,
      error: { code: 'JOB_EXPIRED', message: 'expired', retryable: true },
      completedAt: NOW,
    });
    await expect(
      repository.createWithAdmission(admissionInput(candidate, bounds)),
    ).resolves.toEqual({ created: true });
  },
);

it.each([1, 2])(
  'returns DATABASE_UNAVAILABLE when backlog read %i fails and compensates any admission',
  async (failAt) => {
    let reads = 0;
    const store = new PostgresSpeakingGradingJobRepository(
      interceptStatements(client, (statement) => {
        // Fault injection targets the aggregate; assertions concern durable outcomes.
        if (
          statement.kind === 'raw' &&
          statement.text.includes('"environmentCount"') &&
          ++reads === failAt
        )
          throw new Error('backlog unavailable');
      }),
      releaseSandboxDispatchReservations,
      { read: async () => 0 },
    );
    const candidate = job({ environment: 'sandbox', quotaTracked: false });
    await executeRaw(
      client,
      "INSERT INTO organizations (id, name, status, entitlements) VALUES ($1, 'Speaking failure test', 'active', ARRAY['sandbox_standing'])",
      [candidate.organizationId],
    );
    const release = jest.fn(() =>
      budget.release(candidate.organizationId, candidate.jobId),
    );
    const admit = jest.fn(async () => {
      expect(
        await budget.reserve({
          organizationId: candidate.organizationId,
          requestId: candidate.jobId,
        }),
      ).toBe(true);
      return { admitted: true as const, release };
    });
    await expect(
      store.createWithAdmission({ ...admissionInput(candidate), admit }),
    ).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE', retryable: true });
    expect(admit).toHaveBeenCalledTimes(failAt - 1);
    expect(release).toHaveBeenCalledTimes(failAt - 1);
    await expect(
      repository.findOwned(candidate, candidate.jobId),
    ).resolves.toBeUndefined();
    await expect(repository.countInFlight(candidate)).resolves.toBe(0);
    await expect(
      queryRawRows<{ request_id: string }>(
        client,
        'SELECT request_id FROM sandbox_dispatch_reservations WHERE status = $1',
        ['reserved'],
        { request_id: 'pg/text@1' },
      ),
    ).resolves.toEqual([]);
  },
);

it('recovers an accepted keyed job without reading capacity or spending admission', async () => {
  const accepted = job({ idempotencyKey: 'accepted-key' });
  await repository.create(accepted);
  const store = new PostgresSpeakingGradingJobRepository(
    interceptStatements(client, (statement) => {
      if (
        statement.kind === 'raw' &&
        statement.text.includes('"environmentCount"')
      )
        throw new Error('backlog unavailable');
    }),
    releaseSandboxDispatchReservations,
    { read: async () => 0 },
  );
  const admit = jest.fn(async () => ({ admitted: true as const }));
  await expect(
    store.createWithAdmission({
      ...admissionInput(job({ ...accepted, jobId: 'sgj_' + ulid() }), {
        ...BOUNDS,
        organizationLimit: 0,
      }),
      admit,
    }),
  ).resolves.toEqual({ created: false, existingJobId: accepted.jobId });
  expect(admit).not.toHaveBeenCalled();
});

it('preserves the backlog refusal when compensation fails, leaving the orphan for existing recovery', async () => {
  const candidate = job({ environment: 'sandbox', quotaTracked: false });
  await executeRaw(
    client,
    "INSERT INTO organizations (id, name, status, entitlements) VALUES ($1, 'Speaking compensation test', 'active', ARRAY['sandbox_standing'])",
    [candidate.organizationId],
  );
  const release = jest.fn(async () => {
    throw new Error('release unavailable');
  });
  await expect(
    repository.createWithAdmission({
      ...admissionInput(candidate, { ...BOUNDS, environmentLimit: 1 }),
      admit: async () => {
        expect(
          await budget.reserve({
            organizationId: candidate.organizationId,
            requestId: candidate.jobId,
          }),
        ).toBe(true);
        await otherRepository.create(
          job({ environment: 'sandbox', quotaTracked: false }),
        );
        return { admitted: true, release };
      },
    }),
  ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true });
  expect(release).toHaveBeenCalledTimes(1);
  await expect(
    repository.findOwned(candidate, candidate.jobId),
  ).resolves.toBeUndefined();
  await expect(
    queryRawRows<{ requestId: string }>(
      client,
      'SELECT request_id AS "requestId" FROM sandbox_dispatch_reservations WHERE status = $1',
      ['reserved'],
      { requestId: 'pg/text@1' },
    ),
  ).resolves.toEqual([{ requestId: candidate.jobId }]);
});

it('holds no submit transaction or advisory lock during admission, even with unlimited quota', async () => {
  await repository.createWithAdmission({
    ...admissionInput(job()),
    admit: async () => {
      const transactions = await observer.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name IN ('speaking-bound-submit', 'speaking-bound-other') AND xact_start IS NOT NULL",
      );
      const locks = await observer.query(
        "SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name IN ('speaking-bound-submit', 'speaking-bound-other') AND l.locktype = 'advisory'",
      );
      expect(transactions.rows).toHaveLength(0);
      expect(locks.rows).toHaveLength(0);
      return { admitted: true };
    },
  });
});
