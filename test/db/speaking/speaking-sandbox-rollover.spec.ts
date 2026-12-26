import { Blob } from 'node:buffer';
import { MockAgent } from 'undici/index.js';
import { sandboxBudgetFixture } from '../shared/fixtures/sandbox-budget.fixture';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { isRecord } from '@/common/is-record';
import { createRequestContext } from '@/common/request-context/request-context.factory';
import { speakingV2QuestionGradingAdapter } from '@/downstream/speaking/speaking-v2.adapters';
import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import { ProcessSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/process-speaking-grading-job';
import { SubmitSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/submit-speaking-grading-job';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';
import { fixtureJson } from '../../support/fixtures/json-fixtures';
import { createHttpOperationDispatcher } from '../../support/gateway/http-operation-dispatcher.testing';
import {
  ASSET_ID,
  FakeAudioRepository,
  FakeQueue,
  speakingAsset,
} from '../../support/speaking/speaking-grading-jobs.fixtures';
import {
  createSandboxTestPool,
  sandboxTestDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const SUBMITTED_AT = new Date('2026-09-30T23:59:00.000Z');
const DISPATCHED_AT = new Date('2026-10-01T00:01:00.000Z');
const OWNER = {
  organizationId: 'org_speaking_rollover',
  endUserId: 'learner',
  environment: 'sandbox',
} as const;
const PROVIDER_URL = 'https://ai-speaking.test';
const providerResponse = fixtureJson(
  'ai-speaking',
  'grading-v2-question-post.200.json',
);
const providerPriorities = fixtureJson(
  'ai-speaking',
  'grading-v2-error-priority.provider-sample.json',
);
if (
  !isRecord(providerResponse) ||
  !isRecord(providerResponse['data']) ||
  !isRecord(providerPriorities)
) {
  throw new Error(
    'Speaking provider fixtures must contain data and priorities',
  );
}
// Combine the captured response and priority sample as the response-adapter specs do.
providerResponse['data']['error_priority'] =
  providerPriorities['question_result'];
const PROVIDER_RESPONSE = JSON.stringify(providerResponse);
const client = createFixturePrismaClient(sandboxTestDatabaseUrl());
const pool = createSandboxTestPool();
const repository = new PostgresSpeakingGradingJobRepository(
  client,
  releaseSandboxDispatchReservations,
  { read: async () => 0 },
);
let now: Date;
const budget = sandboxBudgetFixture(client, () => now);
let httpClient: DownstreamHttpClient;
let breakers: DownstreamCircuitBreakers;
let submit: SubmitSpeakingGradingJob;
let worker: ProcessSpeakingGradingJob;
const providerRequest = jest.fn(() => PROVIDER_RESPONSE);
const finalize = jest.fn(async () => 'landed' as const);
const recordWorkerDispatch = jest.fn();
const beginAttempt = jest.fn(async () => 'attempt');

beforeEach(async () => {
  now = SUBMITTED_AT;
  jest.spyOn(Date, 'now').mockImplementation(() => now.getTime());
  await pool.query(
    'TRUNCATE speaking_grading_jobs, sandbox_dispatch_reservations',
  );
  await pool.query(
    'TRUNCATE sandbox_allowance_overrides, sandbox_allowance_defaults',
  );
  await pool.query(
    `INSERT INTO organizations (id, name, status, entitlements) VALUES ($1, 'Speaking rollover test', 'active', ARRAY['sandbox_standing'])
     ON CONFLICT (id) DO UPDATE SET entitlements = EXCLUDED.entitlements`,
    [OWNER.organizationId],
  );
  await pool.query(
    `INSERT INTO sandbox_allowance_defaults (month_start, allowance)
     VALUES (DATE '2026-09-01', 5)`,
  );
  const agent = new MockAgent();
  agent.disableNetConnect();
  agent
    .get(PROVIDER_URL)
    .intercept({
      method: 'POST',
      path: OPERATION_CATALOG['speaking.v2.question-grading'].downstreamPath,
    })
    .reply(200, providerRequest)
    .persist();
  httpClient = new DownstreamHttpClient({ 'ai-speaking': PROVIDER_URL }, agent);
  breakers = new DownstreamCircuitBreakers();
  const dispatcher = createHttpOperationDispatcher(
    httpClient,
    { mint: async () => 'unused' },
    [speakingV2QuestionGradingAdapter],
    { beginAttempt, recordOutcome: async () => undefined },
    budget,
    undefined,
    Math.random,
    breakers,
  );
  const idempotency = new IdempotencyService(
    new InMemoryIdempotencyRepository(),
  );
  const audio = new FakeAudioRepository();
  audio.seed(speakingAsset(OWNER, new Date('2026-10-02T00:00:00Z')));
  const queue = new FakeQueue();
  submit = new SubmitSpeakingGradingJob(
    repository,
    queue,
    audio,
    { consume: async () => ({ stage: 'admitted' }) },
    budget,
    idempotency,
    { isSuspended: async () => false },
    () => undefined,
    {
      organizationLimit: 6,
      environmentLimit: 12,
      durationEstimateSeconds: 300,
    },
    () => now,
  );
  worker = new ProcessSpeakingGradingJob({
    repository,
    queue,
    audioRepository: audio,
    audioStorage: {
      readObject: async () => ({
        blob: new Blob(['synthetic audio']),
        filename: 'audio.wav',
        contentType: 'audio/wav',
      }),
    },
    concurrencyLimiter: {
      acquire: async () => ({
        allowed: true,
        lease: { release: async () => undefined },
      }),
    },
    orchestrator: new GradingOrchestrator(dispatcher, idempotency),
    finalizer: { finalize, recordUndeliveredResponse: async () => undefined },
    meteringTelemetry: { recordWorkerDispatch },
    recordOutcome: () => undefined,
    sandboxBudget: budget,
    now: () => now,
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  breakers.onApplicationShutdown();
  await httpClient.close();
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

async function submitJob(): Promise<string> {
  const context = createRequestContext({
    requestId: 'submit',
    receivedAt: now,
    deadlineMs: 5_000,
    organizationId: OWNER.organizationId,
    apiKeyId: 'ak_rollover',
    userId: OWNER.endUserId,
    identityMode: 'declared_id',
    environment: OWNER.environment,
    scopes: ['speaking.grade'],
  });
  const { result: accepted } = await submit.execute({
    context,
    authenticated: {
      organizationId: OWNER.organizationId,
      apiKeyId: 'ak_rollover',
      environment: 'sandbox',
      scopes: ['speaking.grade'],
      allowedEnvironments: ['sandbox'],
      maxConcurrent: 2,
      rateLimitRpm: 60,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
    },
    request: { audio_asset_id: ASSET_ID, part: 1, question_id: 'question-1' },
  });
  expect(accepted.status).toBe('queued');
  expect((await budget.allowanceFor(OWNER.organizationId))?.reserved).toBe(1);
  return accepted.job_id;
}

it.each(['zero override', 'missing policy', 'exhausted shared ceiling'])(
  'refuses queued rollover with %s before HTTP or model usage and releases its old unit',
  async (refusal) => {
    const jobId = await submitJob();
    if (refusal === 'zero override') {
      await pool.query(
        `INSERT INTO sandbox_allowance_overrides (organization_id, month_start, allowance)
         VALUES ($1, DATE '2026-10-01', 0)`,
        [OWNER.organizationId],
      );
    } else if (refusal === 'missing policy') {
      await pool.query('TRUNCATE sandbox_allowance_defaults');
    } else {
      await pool.query(
        `INSERT INTO sandbox_dispatch_reservations (request_id, organization_id, month_start)
         SELECT 'seed-' || n, 'org_other', DATE '2026-10-01'
         FROM generate_series(1, 500) AS n`,
      );
    }
    now = DISPATCHED_AT;
    await worker.execute({ environment: 'sandbox' });
    await worker.execute({ environment: 'sandbox' });

    expect(providerRequest).not.toHaveBeenCalled();
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(recordWorkerDispatch).not.toHaveBeenCalled();
    await expect(repository.findOwned(OWNER, jobId)).resolves.toMatchObject({
      status: 'failed',
      error: {
        code:
          refusal === 'missing policy' ? 'INTERNAL_ERROR' : 'QUOTA_EXCEEDED',
      },
    });
    await expect(
      pool.query(
        'SELECT status, released_at FROM sandbox_dispatch_reservations WHERE request_id = $1',
        [jobId],
      ),
    ).resolves.toMatchObject({
      rows: [{ status: 'released', released_at: DISPATCHED_AT }],
    });
  },
);

it.each([SUBMITTED_AT, DISPATCHED_AT])(
  'counts one unit and one send for repeated job delivery at %s',
  async (dispatchAt) => {
    const jobId = await submitJob();
    now = dispatchAt;
    const wake = { jobId, environment: 'sandbox' } as const;
    await Promise.all([worker.execute(wake), worker.execute(wake)]);
    await worker.execute(wake);

    expect(providerRequest).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: jobId,
        modelCalled: true,
        occurredAt: dispatchAt,
      }),
    );
    await expect(repository.findOwned(OWNER, jobId)).resolves.toMatchObject({
      status: 'succeeded',
      dispatchStartedAt: dispatchAt,
    });
    expect((await budget.allowanceFor(OWNER.organizationId))?.reserved).toBe(1);
    const dispatchMonth = now.toISOString().slice(0, 7) + '-01';
    await expect(
      pool.query(
        `SELECT month_start::text, count(*)::int AS count FROM sandbox_dispatch_reservations
         WHERE organization_id = $1 AND status = 'reserved' GROUP BY month_start`,
        [OWNER.organizationId],
      ),
    ).resolves.toMatchObject({
      rows: [{ month_start: dispatchMonth, count: 1 }],
    });
  },
);

it('reuses a moved reservation after pre-mark lease recovery', async () => {
  const jobId = await submitJob();
  now = DISPATCHED_AT;
  const reservation = {
    organizationId: OWNER.organizationId,
    requestId: jobId,
  };
  await budget.reserve(reservation);
  await repository.claim({
    jobId,
    now,
    leaseExpiresAt: new Date(now.getTime() + 120_000),
    expireBefore: SUBMITTED_AT,
  });
  now = new Date(now.getTime() + 120_001);
  expect(await repository.releaseExpiredLeases(now)).toEqual([
    { jobId, environment: 'sandbox' },
  ]);
  await worker.execute({ environment: 'sandbox' });
  expect(providerRequest).toHaveBeenCalledTimes(1);
  expect((await budget.allowanceFor(OWNER.organizationId))?.reserved).toBe(1);
  await worker.execute({ environment: 'sandbox' });
  expect(providerRequest).toHaveBeenCalledTimes(1);
});

it('keeps the moved unit consumed and never redispatches after a durable dispatch mark', async () => {
  const jobId = await submitJob();
  now = DISPATCHED_AT;
  await budget.reserve({
    organizationId: OWNER.organizationId,
    requestId: jobId,
  });
  await repository.claim({
    jobId,
    now,
    leaseExpiresAt: new Date(now.getTime() + 120_000),
    expireBefore: SUBMITTED_AT,
  });
  await expect(repository.markDispatchStarted(jobId, now)).resolves.toBe(true);
  now = new Date(now.getTime() + 360_001);
  expect(await repository.releaseExpiredLeases(now)).toEqual([]);
  await worker.execute({ environment: 'sandbox' });
  expect(
    await repository.interruptStaleDispatches({
      startedBefore: now,
      completedAt: now,
      error: {
        code: 'DISPATCH_INTERRUPTED',
        message: 'Dispatch interrupted',
        retryable: true,
      },
    }),
  ).toHaveLength(1);
  await worker.execute({ environment: 'sandbox' });

  expect(providerRequest).not.toHaveBeenCalled();
  expect((await budget.allowanceFor(OWNER.organizationId))?.reserved).toBe(1);
  await expect(repository.findOwned(OWNER, jobId)).resolves.toMatchObject({
    status: 'failed',
    dispatchStartedAt: DISPATCHED_AT,
    error: { code: 'DISPATCH_INTERRUPTED' },
  });
});
