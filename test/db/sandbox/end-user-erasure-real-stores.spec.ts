import { Blob } from 'node:buffer';
import type { OperationContractMap } from '@/catalog/operations/operation-contract';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import {
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { operatorErasureSteps } from '@/cli/clients/operator/operator-end-user-erasure-steps';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import type { DispatchResult } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type {
  CommandFor,
  GradingOrchestratorPort,
} from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import {
  METERING_WRITE_TIMEOUT_MS,
  MeteringService,
} from '@/modules/metering/usage-recording/application/metering.service';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import { PostgresUsageRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage.repository';
import {
  type EndUserErasureStoreSteps,
  endUserErasureStepExecutors,
  reportedErasureStep,
} from '@/modules/privacy/application/end-user-erasure-step-executors';
import { RunEndUserErasureSweep } from '@/modules/privacy/application/run-end-user-erasure-sweep';
import type { ErasureEnvironment } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type { SpeakingAudioAssetStoragePort } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { PostgresSpeakingAudioErasureRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-erasure.repository';
import { dispatchSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/dispatch-speaking-grading-job';
import type {
  NewSpeakingGradingJob,
  SpeakingGradingJob,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { SPEAKING_GRADING_JOB_POLICY } from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import { insertSpeakingGradingJob } from '@/modules/speaking/grading-jobs/infrastructure/postgres/insert-speaking-grading-job';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';
import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';
import { INERT_QUOTA_COUNTER } from '../../support/metering/metering.service.spec-support';
import { completedIdempotencyRecord } from '../../support/privacy/completed-idempotency-record';
import { erasureStepFixture } from '../../support/privacy/end-user-erasure-step-fixture';
import {
  FakeAudioRepository,
  FakeQueue,
  SPEAKING_QUESTION_RESULT,
  speakingJobMeteringTelemetry,
} from '../../support/speaking/speaking-grading-jobs.fixtures';
import {
  createSandboxTestPool,
  createTestPool,
  sandboxTestDatabaseUrl,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { ChartBucket } from '../writing/support/chart-bucket';
import { storeChartUpload } from '../writing/support/chart-database';

// #2259: drives the real sweep over the real stores for both tiers. Object
// erasure (chart and Speaking audio objects) is proven against a real store
// in end-user-erasure-real-object-store.spec.ts; here the buckets are in
// memory.

const ORG = 'org_real_store_erasure';
const OTHER_ORG = 'org_real_store_erasure_other';
const SUBJECT = { organizationId: ORG, endUserId: 'learner-real' };
const OTHER_USER = { organizationId: ORG, endUserId: 'learner-real-other' };
const LONG_WRITING_CREATE_OPERATION =
  'writing.v2.long-writing-exercises.create' as const;
const SAME_ID_OTHER_ORG = {
  organizationId: OTHER_ORG,
  endUserId: 'learner-real',
};
/** Provider settings a real Writing or Speaking erasure call would read. */
const PROVIDER_VARIABLES = [
  'AIHUB_WRITING_PRIVACY_ERASURE_URL',
  'AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE',
  'AIHUB_WRITING_PRIVACY_ERASURE_DEV_URL',
  'AIHUB_WRITING_PRIVACY_ERASURE_DEV_TOKEN_FILE',
  'AIHUB_SPEAKING_PRIVACY_ERASURE_URL',
  'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE',
] as const;

describe('end-user erasure sweep with real stores', () => {
  const savedProviderEnvironment: Record<string, string | undefined> = {};
  const pool: Pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  // The Sandbox tier sees only the Sandbox runtime database (ADR-0244).
  const sandboxPool: Pool = createSandboxTestPool();
  const sandboxClient = createFixturePrismaClient(sandboxTestDatabaseUrl());
  const store = new PostgresEndUserErasureRepository(client);
  const idempotency = new PostgresIdempotencyRepository(client);
  const idempotencyErasure = new PostgresIdempotencySubjectErasure(client);
  /**
   * A no-op audio object store; it records and deletes nothing, since the real S3
   * erasure is proven in end-user-erasure-real-object-store.spec.ts.
   */
  const audioStorage = {
    deleteObject: async (_input: {
      readonly objectKey: string;
    }): Promise<void> => undefined,
  } satisfies Pick<SpeakingAudioAssetStoragePort, 'deleteObject'>;
  const chartObjects = new ChartBucket();

  /** Every step's store, real in the database it runs against. */
  /** Deterministic providers: the lane never calls out. */
  const completedWritingProvider: EndUserErasureStoreSteps['writingProvider'] =
    async () => ({ kind: 'completed', evidence: {} });
  const completedSpeakingProvider: EndUserErasureStoreSteps['speakingProvider'] =
    async () => ({ kind: 'completed', evidence: {} });

  function storesFor(environment: ErasureEnvironment) {
    const runtime = environment === 'sandbox' ? sandboxClient : client;
    return {
      ...operatorErasureSteps({
        runtime,
        chartStorage: () => chartObjects.storage(),
        audioClient: new PostgresSpeakingAudioErasureRepository(runtime),
        audioStorage: () => audioStorage,
        releaseSandboxDispatchReservations,
        databaseNow: async () => new Date(),
      }).steps,
      writingProvider: completedWritingProvider,
      speakingProvider: completedSpeakingProvider,
    };
  }

  beforeAll(async () => {
    for (const name of PROVIDER_VARIABLES) {
      savedProviderEnvironment[name] = process.env[name];
      delete process.env[name];
    }
    await sandboxPool.query(
      `INSERT INTO organizations (id, name, status)
       VALUES ($1, $1, 'active'), ($2, $2, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG, OTHER_ORG],
    );
    await pool.query(
      `INSERT INTO organizations (id, name, status)
       VALUES ($1, $1, 'active'), ($2, $2, 'active')
       ON CONFLICT DO NOTHING`,
      [ORG, OTHER_ORG],
    );
  });

  beforeEach(async () => {
    await pool.query(
      `DELETE FROM end_user_erasure_steps
       WHERE operation_id IN (
         SELECT operation_id FROM end_user_erasure_workflows
         WHERE organization_id = ANY($1)
       )`,
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM end_user_erasure_workflows WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    for (const target of [pool, sandboxPool]) {
      await target.query(
        'DELETE FROM idempotency_records WHERE organization_id = ANY($1)',
        [[ORG, OTHER_ORG]],
      );
    }
  });

  afterAll(async () => {
    for (const name of PROVIDER_VARIABLES) {
      const value = savedProviderEnvironment[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await client.close();
    await sandboxClient.close();
    await pool.end();
    await sandboxPool.end();
  });

  afterEach(async () => {
    for (const target of [pool, sandboxPool]) {
      await target.query(
        `DELETE FROM usage_records WHERE organization_id = ANY($1)`,
        [[ORG, OTHER_ORG]],
      );
      // Ordered: children before the rows they reference.
      for (const table of [
        'writing_practice_grades',
        'writing_practice_attempts',
        'writing_practice_exercises',
        'idempotency_records',
        'writing_practice_session_assignments',
        'speaking_grading_jobs',
        'speaking_v2_result_ownership',
        'speaking_audio_assets',
        'writing_chart_uploads',
      ]) {
        await target.query(
          `DELETE FROM ${table} WHERE organization_id = ANY($1)`,
          [[ORG, OTHER_ORG]],
        );
      }
    }
  });

  function stepsFor(
    environment: ErasureEnvironment,
    overrides: Parameters<typeof erasureStepFixture>[0] = {},
  ) {
    return endUserErasureStepExecutors(
      erasureStepFixture({
        ...storesFor(environment),
        databaseNow: async () => new Date(Date.now() + 600_000),
        ...overrides,
      }),
    );
  }

  async function sweepAll(
    environments: readonly ErasureEnvironment[] = [
      'production',
      'sandbox',
      'control_plane',
    ],
    rounds = 12,
    overrides: Parameters<typeof erasureStepFixture>[0] = {},
  ): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      for (const environment of environments) {
        await new RunEndUserErasureSweep(
          store,
          stepsFor(environment, overrides),
        ).run(environment, 'worker', 20);
      }
    }
  }

  async function sweepRounds(
    executors: ReturnType<typeof stepsFor>,
    environment: ErasureEnvironment,
    rounds: number,
  ): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      await new RunEndUserErasureSweep(store, executors).run(
        environment,
        'worker',
        20,
      );
    }
  }

  it('removes one End-User and leaves another Organization and End-User intact', async () => {
    const otherUser = {
      organizationId: ORG,
      endUserId: 'learner-real-other',
    };
    await store.start({
      ...SUBJECT,
      reason: 'real-store-proof',
      requestedBy: 'operator',
    });
    await completedIdempotencyRecord(
      idempotency,
      'req_a',
      SUBJECT,
      LONG_WRITING_CREATE_OPERATION,
    );
    await completedIdempotencyRecord(idempotency, 'req_b', otherUser);
    await completedIdempotencyRecord(
      idempotency,
      'req_other_org',
      SAME_ID_OTHER_ORG,
    );

    await sweepAll();

    const rows = await pool.query<{ request_id: string }>(
      `SELECT request_id FROM idempotency_records
       WHERE organization_id = ANY($1) ORDER BY request_id`,
      [[ORG, OTHER_ORG]],
    );
    expect(rows.rows.map((row) => row.request_id)).toEqual([
      'req_b',
      'req_other_org',
    ]);
  });

  it('retries a failed batch and then finishes it', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'retry-proof',
      requestedBy: 'operator',
    });
    await completedIdempotencyRecord(idempotency, 'req_retry', SUBJECT);
    let failures = 1;
    const flaky = stepsFor('production', {
      idempotencyRecords: {
        eraseBatch: async (subject, limit) => {
          if (failures > 0) {
            failures -= 1;
            throw databaseUnavailableError();
          }
          return {
            erased: await idempotencyErasure.eraseBatch(subject, limit),
            pending: await idempotencyErasure.countErasable(subject),
          };
        },
      },
    });

    for (let round = 0; round < 12; round += 1) {
      await new RunEndUserErasureSweep(store, flaky).run(
        'production',
        'worker',
        20,
      );
    }
    const rows = await pool.query(
      `SELECT 1 FROM idempotency_records WHERE organization_id = $1 AND end_user_id = $2`,
      [ORG, SUBJECT.endUserId],
    );
    expect(rows.rowCount).toBe(0);
  });

  it('recovers a step left running when its worker died', async () => {
    const started = await store.start({
      ...SUBJECT,
      reason: 'crash-proof',
      requestedBy: 'operator',
    });
    await completedIdempotencyRecord(idempotency, 'req_crash', SUBJECT);
    const [crashed] = await store.claim('production', 'dead-worker', 1);
    if (crashed === undefined) throw new Error('expected a claim');
    // The worker dies: no record() arrives and the lease expires.
    await pool.query(
      `UPDATE end_user_erasure_steps
       SET lease_expires_at = now() - interval '1 second'
       WHERE operation_id = $1 AND environment = $2 AND step_name = $3`,
      [started.operationId, crashed.environment, crashed.stepName],
    );

    await sweepAll(['production']);
    const rows = await pool.query(
      `SELECT 1 FROM idempotency_records WHERE organization_id = $1 AND end_user_id = $2`,
      [ORG, SUBJECT.endUserId],
    );
    expect(rows.rowCount).toBe(0);
  });

  it('records an unavailable store as unresolved and keeps the claim', async () => {
    const started = await store.start({
      ...SUBJECT,
      reason: 'unavailable-proof',
      requestedBy: 'operator',
    });
    const unavailable = stepsFor('production', {
      pendingIdempotency: async () => {
        throw databaseUnavailableError();
      },
    });

    await new RunEndUserErasureSweep(store, unavailable).run(
      'production',
      'worker',
      20,
    );
    const status = await store.status(SUBJECT);
    expect(status?.operationId).toBe(started.operationId);
    expect(
      status?.steps.find(
        (step) =>
          step.stepName === 'drain' && step.environment === 'production',
      )?.lastErrorCode,
    ).toBe('database_unavailable');

    // The store returns: the same step finishes on the next sweeps.
    for (let round = 0; round < 4; round += 1) {
      await new RunEndUserErasureSweep(store, stepsFor('production')).run(
        'production',
        'worker',
        20,
      );
    }
    const recovered = await store.status(SUBJECT);
    expect(
      recovered?.steps.find(
        (step) =>
          step.stepName === 'drain' && step.environment === 'production',
      )?.status,
    ).toBe('completed');
  });

  it('anonymizes a late Speaking worker write that lands before the usage step', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'late-worker-proof',
      requestedBy: 'operator',
    });
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name)
       VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1)
       ON CONFLICT DO NOTHING`,
      [`ak_${ORG}`, ORG],
    );
    const usage = new PostgresUsageActorAnonymizationRepository(client);
    const executors = stepsFor('production', {
      usageRecords: {
        eraseBatch: async (subject, limit) =>
          await usage.eraseActorBatch(subject, limit),
      },
    });

    // Speaking stays held while speaking_provider has not completed.
    await sweepRounds(executors, 'production', 2);
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, actor_id, service,
         operation, environment, outcome, http_status, billable_requests,
         metering_status, total_ms, created_at)
       VALUES ('req_late', $1, $2, $3, 'speaking', 'speaking.grading',
         'production', 'success', 200, 1, 'complete', 10, now())`,
      [ORG, `ak_${ORG}`, SUBJECT.endUserId],
    );
    const before = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_late'`,
    );
    expect(before.rows).toEqual([{ actor_id: SUBJECT.endUserId }]);

    // Usage waits for no live Speaking job, not for the held steps, so it still
    // runs while speaking_provider has not completed and anonymizes the write.
    await sweepRounds(executors, 'production', 3);

    const after = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_late'`,
    );
    expect(after.rows).toEqual([{ actor_id: null }]);
  });

  it('holds a running dispatched Speaking job until the worker finishes and the settle window passes', async () => {
    const speakingJobs = new PostgresSpeakingGradingJobRepository(
      client,
      releaseSandboxDispatchReservations,
      { read: async () => 0 },
    );
    const usageRepository = new PostgresUsageRepository(client);
    const started = await store.start({
      ...SUBJECT,
      reason: 'live-job-gate-proof',
      requestedBy: 'operator',
    });
    // Lift the control-plane Speaking provider hold in the fixture only.
    await pool.query(
      `UPDATE end_user_erasure_steps
       SET status = 'completed'
       WHERE operation_id = $1 AND environment = 'control_plane'
         AND step_name = 'speaking_provider'`,
      [started.operationId],
    );
    const partResultId = `part_${ulid()}`;
    const subjectJob = await seedRunningJob(speakingJobs, SUBJECT, {
      request: { part: 1, questionId: 'question-1', partResultId },
    });
    // Another End-User in the same Organization stays live for the whole test
    // and must not hold this subject.
    const otherUserJob = await seedRunningJob(speakingJobs, OTHER_USER);

    const dispatched = deferred();
    const releaseWorker = deferred();
    const orchestrator: GradingOrchestratorPort = {
      async execute<K extends keyof OperationContractMap>(
        command: CommandFor<K>,
      ): Promise<DispatchResult<OperationContractMap[K]['output']>> {
        if (command.operation !== 'speaking.v2.question-grading') {
          throw new Error(`unexpected operation: ${command.operation}`);
        }
        await command.onBeforeDownstreamSend?.();
        dispatched.resolve();
        await releaseWorker.promise;
        const result: DispatchResult<SpeakingV2QuestionResult> = {
          operation: 'speaking.v2.question-grading',
          data: SPEAKING_QUESTION_RESULT,
          downstreamMs: 100,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          models: [{ provider: 'provider-y', name: 'model-x' }],
          aiProcessingMs: 90,
        };
        return result;
      },
    };
    const usageWrites: Promise<void>[] = [];
    const worker = dispatchSpeakingGradingJob(
      {
        repository: speakingJobs,
        queue: new FakeQueue(),
        audioRepository: new FakeAudioRepository(),
        audioStorage: {
          readObject: async () => {
            throw new Error('unused after dispatch');
          },
        },
        concurrencyLimiter: {
          acquire: async () => ({ allowed: false, retryAfterMs: 1_000 }),
        },
        orchestrator,
        finalizer: new MeteringService(
          {
            insert: (record) => {
              const write = (async () => {
                // real-timer-ok: prove the erasure spec waits for a write past the metering deadline
                await new Promise((resolve) =>
                  setTimeout(resolve, METERING_WRITE_TIMEOUT_MS + 100),
                );
                await usageRepository.insert(record);
              })();
              usageWrites.push(write);
              return write;
            },
          },
          undefined,
          INERT_QUOTA_COUNTER,
        ),
        meteringTelemetry: speakingJobMeteringTelemetry,
        recordOutcome: () => undefined,
        sandboxBudget: { release: async () => undefined },
      },
      () => new Date(),
      subjectJob,
      {
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }),
        filename: 'test.wav',
        contentType: 'audio/wav',
      },
      new Date(Date.now() + 3_600_000),
      new Date(),
    );
    const stepStatus = async (stepName: string) =>
      (await store.status(SUBJECT))?.steps.find(
        (step) =>
          step.environment === 'production' && step.stepName === stepName,
      )?.status;

    try {
      await dispatched.promise;
      await sweepAll(['production']);

      const duringJob = await speakingJobs.findOwned(
        { ...SUBJECT, environment: 'production' },
        subjectJob.jobId,
      );
      expect(duringJob?.status).toBe('running');
      expect(duringJob?.dispatchStartedAt).toBeInstanceOf(Date);
      expect(await stepStatus('speaking_grading_jobs')).toBe('held');
      expect(await stepStatus('speaking_result_ownership')).toBe('pending');
      expect(await stepStatus('usage_records')).toBe('held');
    } finally {
      releaseWorker.resolve();
      try {
        await worker;
      } finally {
        await Promise.all(usageWrites);
      }
    }

    // The late worker finishes after the sweep held both steps, writing the
    // result ownership rows and a usage row carrying the subject's ID.
    expect(
      await speakingJobs.findOwned(
        { ...SUBJECT, environment: 'production' },
        subjectJob.jobId,
      ),
    ).toMatchObject({ status: 'succeeded' });
    const ownershipBefore = await pool.query<{ kind: string; id: string }>(
      `SELECT kind, id FROM speaking_v2_result_ownership
       WHERE organization_id = $1 AND environment = 'production'
         AND end_user_id = $2
       ORDER BY kind, id`,
      [ORG, SUBJECT.endUserId],
    );
    expect(ownershipBefore.rows).toEqual([
      { kind: 'part', id: partResultId },
      { kind: 'response', id: SPEAKING_QUESTION_RESULT.meta.response_id },
    ]);
    const usageBefore = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = $1`,
      [subjectJob.jobId],
    );
    expect(usageBefore.rows).toEqual([{ actor_id: SUBJECT.endUserId }]);

    // Even once not_before expires, a freshly finished job stays inside the
    // two-minute settle window and continues holding both steps.
    await clearHeldNotBefore(started.operationId);
    await sweepAll(['production']);
    expect(await stepStatus('speaking_grading_jobs')).toBe('held');
    expect(await stepStatus('usage_records')).toBe('held');

    // Simulate the two-minute settle window passing with fixture timestamps.
    await pool.query(
      `UPDATE speaking_grading_jobs
       SET completed_at = now() - $2 * interval '1 millisecond'
       WHERE job_id = $1`,
      [
        subjectJob.jobId,
        SPEAKING_GRADING_JOB_POLICY.quotaReservationReleaseAfterMs + 1_000,
      ],
    );
    await clearHeldNotBefore(started.operationId);
    await sweepAll(['production']);

    for (const stepName of [
      'speaking_grading_jobs',
      'speaking_result_ownership',
      'usage_records',
    ] as const) {
      expect(await stepStatus(stepName)).toBe('completed');
    }
    expect(
      await speakingJobs.findOwned(
        { ...SUBJECT, environment: 'production' },
        subjectJob.jobId,
      ),
    ).toBeUndefined();
    const ownershipAfter = await pool.query(
      `SELECT 1 FROM speaking_v2_result_ownership
       WHERE organization_id = $1 AND end_user_id = $2`,
      [ORG, SUBJECT.endUserId],
    );
    expect(ownershipAfter.rowCount).toBe(0);
    const usageForSubject = await pool.query<{
      request_id: string;
      actor_id: string | null;
    }>(
      `SELECT request_id, actor_id FROM usage_records
       WHERE organization_id = $1 AND request_id = $2`,
      [ORG, subjectJob.jobId],
    );
    expect(usageForSubject.rows).toEqual([
      { request_id: subjectJob.jobId, actor_id: null },
    ]);
    const retainedActor = await pool.query(
      `SELECT 1 FROM usage_records
       WHERE organization_id = $1 AND actor_id = $2`,
      [ORG, SUBJECT.endUserId],
    );
    expect(retainedActor.rowCount).toBe(0);
    expect(
      await speakingJobs.findOwned(
        { ...OTHER_USER, environment: 'production' },
        otherUserJob.jobId,
      ),
    ).toMatchObject({ status: 'running' });
  });

  it('keeps another subject row for the usage store', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'survival',
      requestedBy: 'operator',
    });
    await pool.query(
      `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name)
       VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1)
       ON CONFLICT DO NOTHING`,
      [`ak_${ORG}`, ORG],
    );
    await pool.query(
      `INSERT INTO usage_records (
         request_id, organization_id, api_key_id, actor_id, service,
         operation, environment, outcome, http_status, billable_requests,
         metering_status, total_ms, created_at)
       VALUES ('req_other_user', $1, $2, $3, 'writing', 'writing.task2.grade',
         'production', 'success', 200, 1, 'complete', 10, now())`,
      [ORG, `ak_${ORG}`, OTHER_USER.endUserId],
    );
    await sweepAll(['production']);
    const kept = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_other_user'`,
    );
    expect(kept.rows).toEqual([{ actor_id: OTHER_USER.endUserId }]);
  });

  it('erases a Sandbox chart upload through the sweep', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'chart-proof',
      requestedBy: 'operator',
    });
    const bucket = new ChartBucket();
    await sandboxPool.query(
      `INSERT INTO writing_chart_uploads
         (id, organization_id, end_user_id, environment, staging_key,
          published_key, content_type, byte_size, status, created_at,
          expires_at)
       VALUES ('chart_sandbox_sweep', $1, $2, 'sandbox', 'staging_sandbox',
         'published_sandbox', 'image/png', 1, 'open',
         now() - interval '2 hours', now() - interval '1 hour')`,
      [ORG, SUBJECT.endUserId],
    );
    bucket.staged.add('staging_sandbox');
    bucket.published.add('published_sandbox');
    try {
      const executors = (environment: ErasureEnvironment) =>
        stepsFor(environment, {
          writingChartUploads: reportedErasureStep(
            async (subject, limit) =>
              await new EraseWritingChartUploads(
                new PostgresWritingChartUploadRepository(sandboxClient),
                bucket.storage(),
                async () => new Date(),
              ).execute(subject, limit),
          ),
        });

      await sweepRounds(executors('sandbox'), 'sandbox', 3);

      const { rowCount } = await sandboxPool.query(
        `SELECT 1 FROM writing_chart_uploads WHERE id = 'chart_sandbox_sweep'`,
      );
      expect(rowCount).toBe(0);
    } finally {
      await sandboxPool.query(
        `DELETE FROM writing_chart_uploads WHERE id = 'chart_sandbox_sweep'`,
      );
    }
    expect(bucket.published.has('published_sandbox')).toBe(false);
  });

  // One row for the subject, one for another End-User of the same
  // Organization, and one for the same End-User ID under another
  // Organization, in both runtime databases.
  const SUBJECTS = [
    { label: 'subject', value: SUBJECT },
    { label: 'other_user', value: OTHER_USER },
    { label: 'other_org', value: SAME_ID_OTHER_ORG },
  ] as const;

  it('erases the subject in both environments and keeps another Organization and End-User in both', async () => {
    await store.start({
      ...SUBJECT,
      reason: 'two-environment-proof',
      requestedBy: 'operator',
    });
    for (const runtime of [client, sandboxClient]) {
      await seedEveryStore(runtime, SUBJECTS);
    }
    // Sandbox practice assignments live only in the Sandbox runtime database,
    // and are erased only after the Writing provider step completes.
    await sandboxClient.orm.public.WritingPracticeSessionAssignment.createAll(
      SUBJECTS.map(({ label, value }) => ({
        sessionKey: `session_${label}`,
        organizationId: value.organizationId,
        endUserId: value.endUserId,
        useDev: false,
      })),
    );

    // The assignment step is held by the control-plane Writing provider
    // step, so the control plane must sweep too, and before the runtime
    // environments so their steps see it completed in the same round.
    await sweepAll(['control_plane', 'production', 'sandbox']);

    for (const [database, runtime] of [
      ['production', client],
      ['sandbox', sandboxClient],
    ] as const) {
      const remaining = await remainingRows(runtime, database);
      // The seed writes each row with its database's environment, so a
      // Sandbox chart row says 'sandbox' (a row's own column, not the label).
      const chartEnvironments = await queryRawRows<{
        environment: AihubEnvironment;
      }>(
        runtime,
        `SELECT DISTINCT environment FROM writing_chart_uploads
         WHERE organization_id = ANY($1)`,
        [[ORG, OTHER_ORG]],
        { environment: 'pg/text@1' },
      );
      expect(chartEnvironments.map((row) => row.environment)).toEqual([
        database,
      ]);
      // Each store is asserted per owner: the subject's rows are gone where
      // its step erases, and the other Organization (same End-User ID) and the
      // other End-User (same Organization) keep theirs. `remainingRows` labels
      // every row with this database, so one expectation serves both.
      const expected = {
        idempotency: [
          `${database}:req_other_org`,
          `${database}:req_other_user`,
        ],
        usageActors: [
          `${database}:${ORG}:learner-real-other`,
          `${database}:${OTHER_ORG}:learner-real`,
        ],
        usageAnonymized: [`${database}:usage_subject`],
        chartUploads: [
          `${database}:${ORG}:learner-real-other`,
          `${database}:${OTHER_ORG}:learner-real`,
        ],
        audioAssets: [
          `${database}:${ORG}:learner-real-other`,
          `${database}:${OTHER_ORG}:learner-real`,
        ],
        speakingJobs: [
          `${database}:${ORG}:learner-real-other`,
          `${database}:${OTHER_ORG}:learner-real`,
        ],
        resultOwnership: [`${database}:other_org`, `${database}:other_user`],
        practiceAttempts: [
          `${database}:${ORG}:attempt_other_user`,
          `${database}:${OTHER_ORG}:attempt_other_org`,
        ],
        practiceGrades: [
          `${database}:${ORG}:grade_other_user`,
          `${database}:${OTHER_ORG}:grade_other_org`,
        ],
        practiceExercises: [
          `${database}:${ORG}:exercise_other_user`,
          `${database}:${OTHER_ORG}:exercise_other_org`,
        ],
        // Assignments exist only in the Sandbox database. Their step runs once
        // the Writing provider step completes, so it erases the subject's row
        // and keeps every other owner's.
        practiceAssignments:
          database === 'production'
            ? []
            : [
                `${database}:${ORG}:session_other_user`,
                `${database}:${OTHER_ORG}:session_other_org`,
              ],
      };
      expect(remaining).toEqual(expected);
    }
    // The Speaking provider step completed, so the steps it held ran and
    // erased the subject's rows in both environments.
    const status = await store.status(SUBJECT);
    for (const stepName of [
      'speaking_grading_jobs',
      'speaking_result_ownership',
    ] as const) {
      for (const environment of ['production', 'sandbox'] as const) {
        expect(
          status?.steps.find(
            (step) =>
              step.stepName === stepName && step.environment === environment,
          )?.status,
        ).toBe('completed');
      }
    }
  });

  it('holds Speaking rows while speaking_provider is not_configured and erases them after resume', async () => {
    const started = await store.start({
      ...SUBJECT,
      reason: 'speaking-hold-and-resume',
      requestedBy: 'operator',
    });
    for (const runtime of [client, sandboxClient]) {
      await seedEveryStore(runtime, SUBJECTS);
    }
    const checkSpeaking = async (
      providerStatus: 'action_required' | 'completed',
      stepStatus: 'held' | 'completed',
      includeSubject: boolean,
    ) => {
      const status = await store.status(SUBJECT);
      const step = (name: string, environment: ErasureEnvironment) =>
        status?.steps.find(
          (row) => row.stepName === name && row.environment === environment,
        );
      expect(step('speaking_provider', 'control_plane')).toMatchObject({
        status: providerStatus,
        lastErrorCode:
          providerStatus === 'action_required' ? 'not_configured' : null,
      });
      for (const [database, runtime] of [
        ['production', client],
        ['sandbox', sandboxClient],
      ] as const) {
        expect(step('speaking_grading_jobs', database)?.status).toBe(
          stepStatus,
        );
        expect(step('speaking_result_ownership', database)?.status).toBe(
          stepStatus,
        );
        const remaining = await remainingRows(runtime, database);
        expect(remaining.speakingJobs).toEqual([
          ...(includeSubject ? [`${database}:${ORG}:learner-real`] : []),
          `${database}:${ORG}:learner-real-other`,
          `${database}:${OTHER_ORG}:learner-real`,
        ]);
        expect(remaining.resultOwnership).toEqual([
          `${database}:other_org`,
          `${database}:other_user`,
          ...(includeSubject ? [`${database}:subject`] : []),
        ]);
      }
    };

    await sweepAll(['control_plane', 'production', 'sandbox'], 12, {
      speakingProvider: async () => ({
        kind: 'action_required',
        errorCode: 'not_configured',
      }),
    });
    await checkSpeaking('action_required', 'held', true);

    await expect(
      store.resume(SUBJECT, 'operator', 'speaking-enabled'),
    ).resolves.toBe(true);
    await clearHeldNotBefore(started.operationId);
    await sweepAll(['control_plane', 'production', 'sandbox']);
    await checkSpeaking('completed', 'completed', false);
  });

  // #2497: a step completes on `pending`, so every store must count the rows
  // its batch left behind and must not count another owner's.
  it('reports the exact rows each store still holds after a batch', async () => {
    await seedEveryStore(sandboxClient, [
      { label: 'subject_1', value: SUBJECT },
      { label: 'subject_2', value: SUBJECT },
      { label: 'subject_3', value: SUBJECT },
      { label: 'other_user', value: OTHER_USER },
      { label: 'other_org', value: SAME_ID_OTHER_ORG },
    ]);
    await sandboxClient.orm.public.WritingPracticeSessionAssignment.createAll(
      [SUBJECT, SUBJECT, SUBJECT, OTHER_USER, SAME_ID_OTHER_ORG].map(
        (owner, index) => ({
          ...owner,
          sessionKey: `session_exact_${index}`,
          useDev: false,
        }),
      ),
    );
    const stores = storesFor('sandbox');

    for (const name of [
      'writingChartUploads',
      'speakingAudio',
      'speakingGradingJobs',
      'speakingResultOwnership',
      'idempotencyRecords',
      // Children first: deleting an exercise cascades to its attempts.
      'writingPracticeAttempts',
      'writingPracticeGrades',
      'writingPracticeExercises',
      'usageRecords',
      'writingPracticeAssignments',
    ] as const) {
      const passes = [
        await stores[name].eraseBatch(SUBJECT, 2),
        // Exactly the last row: nothing is left, so no empty pass follows.
        await stores[name].eraseBatch(SUBJECT, 1),
      ];
      expect({ name, passes }).toEqual({
        name,
        passes: [
          { erased: 2, pending: 1 },
          { erased: 1, pending: 0 },
        ],
      });
    }
  });

  type Runtime = ReturnType<typeof createFixturePrismaClient>;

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

  async function seedRunningJob(
    repository: PostgresSpeakingGradingJobRepository,
    owner: ErasureSubject,
    overrides: Partial<NewSpeakingGradingJob> = {},
  ): Promise<SpeakingGradingJob> {
    const now = new Date();
    const job: NewSpeakingGradingJob = {
      jobId: `sgj_${ulid()}`,
      organizationId: owner.organizationId,
      endUserId: owner.endUserId,
      environment: 'production',
      identityMode: 'declared_id',
      apiKeyId: `ak_${owner.organizationId}`,
      maxConcurrent: 3,
      quotaTracked: false,
      quotaUnverified: false,
      audioAssetId: `aud_${ulid()}`,
      request: { part: 1, questionId: 'question-1' },
      createdAt: now,
      ...overrides,
    };
    await repository.create(job);
    const claimed = await repository.claim({
      jobId: job.jobId,
      now,
      leaseExpiresAt: new Date(now.getTime() + 60_000),
      expireBefore: new Date(now.getTime() - 15 * 60_000),
    });
    if (claimed === undefined) {
      throw new Error(`expected a claim for ${job.jobId}`);
    }
    return claimed;
  }

  async function clearHeldNotBefore(operationId: string): Promise<void> {
    await pool.query(
      `UPDATE end_user_erasure_steps
       SET not_before = now() - interval '1 second'
       WHERE operation_id = $1 AND environment = 'production'
         AND status = 'held'`,
      [operationId],
    );
  }

  /**
   * Every erased Postgres store gets a row for each subject. Rows are
   * written through the real repositories or Prisma models, and deterministic
   * IDs carry the subject's label so the leftovers are readable.
   */
  async function seedEveryStore(
    runtime: Runtime,
    subjects: readonly {
      readonly label: string;
      readonly value: typeof SUBJECT;
    }[],
  ): Promise<void> {
    // Each row carries the environment of the database it lives in, so the
    // stores read exactly what a real tier would have written; the chart seed
    // is given it explicitly because its default is 'production'.
    for (const { label, value } of subjects) {
      const { organizationId, endUserId } = value;
      const environment =
        runtime === sandboxClient
          ? ('sandbox' as const)
          : ('production' as const);
      await completedIdempotencyRecord(
        new PostgresIdempotencyRepository(runtime),
        `req_${label}`,
        value,
      );
      await executeRaw(
        runtime,
        `INSERT INTO usage_records (
           request_id, organization_id, api_key_id, actor_id, service,
           operation, environment, outcome, http_status, billable_requests,
           metering_status, total_ms, created_at)
         VALUES ($1, $2, $3, $4, 'writing', 'writing.task2.grade',
           $5, 'success', 200, 1, 'complete', 10, now())`,
        [
          `usage_${label}`,
          organizationId,
          `ak_${organizationId}`,
          endUserId,
          environment,
        ],
      );
      await storeChartUpload(
        runtime === sandboxClient ? sandboxPool : pool,
        { organizationId, endUserId, environment, status: 'published' },
        new Date(),
      );
      const audioId = `aud_${ulid()}`;
      await runtime.orm.public.SpeakingAudioAsset.create({
        id: audioId,
        organizationId,
        endUserId,
        environment,
        objectKey: `orgs/${organizationId}/speaking/${audioId}/original`,
        contentType: 'audio/wav',
        byteSize: 1_024,
        acceptedAt: new Date(Date.now() - 3_600_000),
        retentionExpiresAt: new Date(Date.now() + 86_400_000),
      });
      // Speaking jobs and result ownership are erased only after the
      // Speaking provider step completes (#288, #2781).
      await insertSpeakingGradingJob(runtime, {
        organizationId,
        endUserId,
        environment,
        identityMode: 'declared_id',
        jobId: `sgj_${ulid()}`,
        apiKeyId: `ak_${organizationId}`,
        maxConcurrent: 1,
        quotaTracked: false,
        quotaUnverified: false,
        audioAssetId: audioId,
        request: { part: 1, questionId: 'question-1' },
        createdAt: new Date(),
      });
      if (label === 'subject') {
        // A finished job is not live, so the usage step's gate lets it run
        // (and once speaking_provider completes, speaking_grading_jobs too).
        // The job was just written to this database, so this is the database
        // to settle it in.
        await runtime.orm.public.SpeakingGradingJob.where((f, { fns }) =>
          fns.and(
            f.organizationId.eq(organizationId),
            f.endUserId.eq(endUserId),
          ),
        ).updateAndCount({
          status: 'succeeded',
          completedAt: new Date(Date.now() - 3_600_000),
        });
      }
      await runtime.orm.public.SpeakingV2ResultOwnership.create({
        organizationId,
        environment,
        endUserId,
        kind: 'response',
        id: label,
      });
      const sessionId = `session_${label}`;
      const owner = { environment, organizationId, endUserId };
      await runtime.orm.public.WritingPracticeExercise.create({
        exerciseId: `exercise_${label}`,
        ...owner,
        sessionId,
        exerciseIndex: 1,
        meta: {},
        exercise: [],
        plannedTypes: [],
      });
      await runtime.orm.public.WritingPracticeAttempt.create({
        attemptId: `attempt_${label}`,
        exerciseId: `exercise_${label}`,
        ...owner,
        answersFormat: 'by-question-number',
        answers: {},
        verifiedScore: { correct_count: 1, total: 1 },
        serverReceiptTime: new Date(),
        status: 'verified',
      });
      await runtime.orm.public.WritingPracticeGrade.create({
        gradeId: `grade_${label}`,
        exerciseId: `exercise_${label}`,
        ...owner,
        questionNo: 1,
        answerSha256: 'a'.repeat(64),
        outcome: 'succeeded',
        score: 5,
        feedback: 'ok',
        createdAt: new Date(),
      });
    }
  }

  /** What an erased store still holds after the sweep, as sorted labels. */
  async function remainingRows(
    runtime: Runtime,
    database: 'production' | 'sandbox',
  ) {
    const organizations = [ORG, OTHER_ORG];
    // Every row is labelled by the database it was read from and by its
    // owner (organization id plus end-user id where the table has both), so
    // one assertion can tell the subject from another Organization's row
    // that shares the same End-User ID.
    // Each query is a literal at its call site below; this helper only binds
    // the Organization list and labels what comes back.
    const rows = async (sql: string, column: string): Promise<string[]> =>
      (
        await queryRawRows(
          runtime, // arch-check: test wrapper, callers pass literals
          sql,
          [organizations],
          { [column]: 'pg/text@1' },
        )
      )
        .flatMap((row) => {
          const value = row[column];
          if (typeof value === 'string' || typeof value === 'number') {
            return [`${database}:${value}`];
          }
          return [];
        })
        .sort();
    return {
      idempotency: await rows(
        `SELECT request_id FROM idempotency_records
         WHERE organization_id = ANY($1)`,
        'request_id',
      ),
      usageActors: await rows(
        `SELECT organization_id || ':' || actor_id AS id FROM usage_records
         WHERE organization_id = ANY($1) AND actor_id IS NOT NULL
         ORDER BY actor_id`,
        'id',
      ),
      usageAnonymized: await rows(
        `SELECT request_id AS id FROM usage_records
         WHERE organization_id = ANY($1) AND actor_id IS NULL
         ORDER BY request_id`,
        'id',
      ),
      chartUploads: await rows(
        `SELECT organization_id || ':' || end_user_id AS id
         FROM writing_chart_uploads
         WHERE organization_id = ANY($1)`,
        'id',
      ),
      audioAssets: await rows(
        `SELECT organization_id || ':' || end_user_id AS id
         FROM speaking_audio_assets
         WHERE organization_id = ANY($1)`,
        'id',
      ),
      practiceAttempts: await rows(
        `SELECT organization_id || ':' || attempt_id AS id
         FROM writing_practice_attempts
         WHERE organization_id = ANY($1)`,
        'id',
      ),
      practiceGrades: await rows(
        `SELECT organization_id || ':' || grade_id AS id
         FROM writing_practice_grades
         WHERE organization_id = ANY($1)`,
        'id',
      ),
      practiceExercises: await rows(
        `SELECT organization_id || ':' || exercise_id AS id
         FROM writing_practice_exercises
         WHERE organization_id = ANY($1)`,
        'id',
      ),
      practiceAssignments: await rows(
        `SELECT organization_id || ':' || session_key AS id
         FROM writing_practice_session_assignments
         WHERE organization_id = ANY($1)`,
        'id',
      ),
      speakingJobs: await rows(
        `SELECT organization_id || ':' || end_user_id AS id
         FROM speaking_grading_jobs
         WHERE organization_id = ANY($1)`,
        'id',
      ),
      resultOwnership: await rows(
        `SELECT id FROM speaking_v2_result_ownership
         WHERE organization_id = ANY($1)`,
        'id',
      ),
    };
  }
});
