import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import { PostgresIdempotencySubjectErasure } from '@/modules/idempotency/infrastructure/postgres-idempotency-subject-erasure';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import {
  countedErasureStep,
  endUserErasureStepExecutors,
  reportedErasureStep,
} from '@/modules/privacy/application/end-user-erasure-step-executors';
import { RunEndUserErasureSweep } from '@/modules/privacy/application/run-end-user-erasure-sweep';
import type { ErasureEnvironment } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import type { SpeakingAudioAssetStoragePort } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { PostgresSpeakingAudioErasureRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-erasure.repository';
import { EraseSpeakingGradingJobs } from '@/modules/speaking/grading-jobs/application/erase-speaking-grading-jobs';
import { insertSpeakingGradingJob } from '@/modules/speaking/grading-jobs/infrastructure/postgres/insert-speaking-grading-job';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';
import { EraseSpeakingResultOwnership } from '@/modules/speaking/grading/application/erase-speaking-result-ownership';
import { PostgresSpeakingV2ResultOwnershipRepository } from '@/modules/speaking/grading/infrastructure/postgres-speaking-v2-result-ownership.repository';
import { EraseSpeakingAudio } from '@/modules/speaking/public/speaking-audio-upload-sweep';

import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { EraseWritingPracticeAttempts } from '@/modules/writing/grading/application/lifecycle/erase-writing-practice-attempts';
import { EraseWritingPracticeExercises } from '@/modules/writing/grading/application/lifecycle/erase-writing-practice-exercises';
import { PostgresWritingPracticeAttemptRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-attempt.repository';
import { PostgresWritingPracticeExerciseRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-exercise.repository';
import { PostgresWritingPracticeGradeRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-practice-grade.repository';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';
import { completedIdempotencyRecord } from '../../support/privacy/completed-idempotency-record';
import { erasureStepFixture } from '../../support/privacy/end-user-erasure-step-fixture';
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
const SAME_ID_OTHER_ORG = {
  organizationId: OTHER_ORG,
  endUserId: 'learner-real',
};

describe('end-user erasure sweep with real stores', () => {
  const pool: Pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  // The Sandbox tier sees only the Sandbox runtime database (ADR-0244).
  const sandboxPool: Pool = createSandboxTestPool();
  const sandboxClient = createFixturePrismaClient(sandboxTestDatabaseUrl());
  const store = new PostgresEndUserErasureRepository(client);
  const idempotency = new PostgresIdempotencyRepository(client);
  const idempotencyErasure = new PostgresIdempotencySubjectErasure(client);
  /** An in-memory audio object store; the real S3 one is in its own spec. */
  const audioObjects = new Set<string>();
  const audioStorage = {
    deleteObject: async ({
      objectKey,
    }: {
      readonly objectKey: string;
    }): Promise<void> => {
      audioObjects.delete(objectKey);
    },
  } satisfies Pick<SpeakingAudioAssetStoragePort, 'deleteObject'>;
  const chartObjects = new ChartBucket();
  const quotaCounter = { read: async () => 0 };

  /** Every step's store, real in the database it runs against. */
  function storesFor(environment: ErasureEnvironment) {
    const runtime = environment === 'sandbox' ? sandboxClient : client;
    const idempotencyStore = new PostgresIdempotencySubjectErasure(runtime);
    const assignments = new PostgresWritingPracticeRouting(runtime);
    const attempts = new EraseWritingPracticeAttempts(
      new PostgresWritingPracticeAttemptRepository(runtime),
      new PostgresWritingPracticeGradeRepository(runtime),
    );
    const speakingJobs = new EraseSpeakingGradingJobs(
      new PostgresSpeakingGradingJobRepository(
        runtime,
        releaseSandboxDispatchReservations,
        quotaCounter,
      ),
    );
    return {
      idempotencyRecords: countedErasureStep(
        async (subject, limit) =>
          await idempotencyStore.eraseBatch(subject, limit),
      ),
      pendingIdempotency: (subject: ErasureSubject) =>
        idempotencyStore.countPending(subject),
      writingPracticeAssignments: countedErasureStep(
        async (subject, limit) =>
          await assignments.eraseSubjectAssignments(subject, limit),
      ),
      practiceUpstreams: async (key: {
        readonly organizationId: string;
        readonly endUserId: string;
        readonly limit: number;
      }) => await assignments.listSubjectUpstreams(key),
      writingChartUploads: reportedErasureStep(
        async (subject, limit) =>
          await new EraseWritingChartUploads(
            new PostgresWritingChartUploadRepository(runtime),
            chartObjects.storage(),
            async () => new Date(),
          ).execute(subject, limit),
      ),
      speakingAudio: reportedErasureStep(
        async (subject, limit) =>
          await new EraseSpeakingAudio(
            new PostgresSpeakingAudioErasureRepository(runtime),
            audioStorage,
            async () => new Date(),
          ).execute(subject, limit),
      ),
      speakingGradingJobs: countedErasureStep(
        async (subject, limit) => await speakingJobs.execute(subject, limit),
      ),
      liveSpeakingJobs: async (subject: ErasureSubject) =>
        await speakingJobs.countLive(subject),
      speakingResultOwnership: countedErasureStep(
        async (subject, limit) =>
          await new EraseSpeakingResultOwnership(
            new PostgresSpeakingV2ResultOwnershipRepository(runtime),
          ).execute(subject, limit),
      ),
      usageRecords: countedErasureStep(
        async (subject, limit) =>
          await new PostgresUsageActorAnonymizationRepository(
            runtime,
          ).anonymizeActorBatch(subject, limit),
      ),
      writingPracticeAttempts: countedErasureStep(
        async (subject, limit) => await attempts.eraseAttempts(subject, limit),
      ),
      writingPracticeGrades: countedErasureStep(
        async (subject, limit) => await attempts.eraseGrades(subject, limit),
      ),
      writingPracticeExercises: countedErasureStep(
        async (subject, limit) =>
          (
            await new EraseWritingPracticeExercises(
              new PostgresWritingPracticeExerciseRepository(runtime),
            ).execute(subject, limit)
          ).erased,
      ),
    };
  }

  beforeAll(async () => {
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
  ): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
      for (const environment of environments) {
        await new RunEndUserErasureSweep(store, stepsFor(environment)).run(
          environment,
          'worker',
          20,
        );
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
    await completedIdempotencyRecord(idempotency, 'req_a', SUBJECT);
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
            pending: 0,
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
        eraseBatch: async (subject, limit) => ({
          erased: await usage.anonymizeActorBatch(subject, limit),
          pending: 0,
        }),
      },
    });

    // Speaking stays held without a provider contract.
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
    // runs while the provider contract is missing and anonymizes the write.
    await sweepRounds(executors, 'production', 3);

    const after = await pool.query<{ actor_id: string | null }>(
      `SELECT actor_id FROM usage_records WHERE request_id = 'req_late'`,
    );
    expect(after.rows).toEqual([{ actor_id: null }]);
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
    await sandboxClient.writingPracticeSessionAssignment.createMany({
      data: SUBJECTS.map(({ label, value }) => ({
        sessionKey: `session_${label}`,
        organizationId: value.organizationId,
        endUserId: value.endUserId,
        useDev: false,
      })),
    });

    // The assignment step is held by the control-plane Writing provider
    // step, so the control plane must sweep too.
    await sweepAll(['production', 'sandbox', 'control_plane']);

    for (const [database, runtime] of [
      ['production', client],
      ['sandbox', sandboxClient],
    ] as const) {
      const remaining = await remainingRows(runtime, database);
      // The seed writes each row with its database's environment, so a
      // Sandbox chart row says 'sandbox' (a row's own column, not the label).
      const chartEnvironments = await runtime.$queryRawUnsafe<
        readonly { environment: string }[]
      >(
        `SELECT DISTINCT environment FROM writing_chart_uploads
         WHERE organization_id = ANY($1)`,
        [ORG, OTHER_ORG],
      );
      expect(chartEnvironments.map((row) => row.environment)).toEqual([
        database,
      ]);
      // Each store is asserted per owner. The other Organization shares the
      // subject's End-User ID and the other End-User shares its Organization,
      // so a bare ID list could not tell them apart; the environment prefix
      // also pins which database the row was read from.
      const expected =
        database === 'production'
          ? {
              idempotency: [
                'production:req_other_org',
                'production:req_other_user',
              ],
              usageActors: [
                'production:org_real_store_erasure:learner-real-other',
                'production:org_real_store_erasure_other:learner-real',
              ],
              usageAnonymized: ['production:usage_subject'],
              chartUploads: [
                'production:org_real_store_erasure:learner-real-other',
                'production:org_real_store_erasure_other:learner-real',
              ],
              audioAssets: [
                'production:org_real_store_erasure:learner-real-other',
                'production:org_real_store_erasure_other:learner-real',
              ],
              speakingJobs: [
                'production:org_real_store_erasure:learner-real',
                'production:org_real_store_erasure:learner-real-other',
                'production:org_real_store_erasure_other:learner-real',
              ],
              resultOwnership: [
                'production:other_org',
                'production:other_user',
                'production:subject',
              ],
              practiceAttempts: [
                'production:org_real_store_erasure:attempt_other_user',
                'production:org_real_store_erasure_other:attempt_other_org',
              ],
              practiceGrades: [
                'production:org_real_store_erasure:grade_other_user',
                'production:org_real_store_erasure_other:grade_other_org',
              ],
              practiceExercises: [
                'production:org_real_store_erasure:exercise_other_user',
                'production:org_real_store_erasure_other:exercise_other_org',
              ],
              practiceAssignments: [],
            }
          : {
              idempotency: ['sandbox:req_other_org', 'sandbox:req_other_user'],
              usageActors: [
                'sandbox:org_real_store_erasure:learner-real-other',
                'sandbox:org_real_store_erasure_other:learner-real',
              ],
              usageAnonymized: ['sandbox:usage_subject'],
              chartUploads: [
                'sandbox:org_real_store_erasure:learner-real-other',
                'sandbox:org_real_store_erasure_other:learner-real',
              ],
              audioAssets: [
                'sandbox:org_real_store_erasure:learner-real-other',
                'sandbox:org_real_store_erasure_other:learner-real',
              ],
              speakingJobs: [
                'sandbox:org_real_store_erasure:learner-real',
                'sandbox:org_real_store_erasure:learner-real-other',
                'sandbox:org_real_store_erasure_other:learner-real',
              ],
              resultOwnership: [
                'sandbox:other_org',
                'sandbox:other_user',
                'sandbox:subject',
              ],
              practiceAttempts: [
                'sandbox:org_real_store_erasure:attempt_other_user',
                'sandbox:org_real_store_erasure_other:attempt_other_org',
              ],
              practiceGrades: [
                'sandbox:org_real_store_erasure:grade_other_user',
                'sandbox:org_real_store_erasure_other:grade_other_org',
              ],
              practiceExercises: [
                'sandbox:org_real_store_erasure:exercise_other_user',
                'sandbox:org_real_store_erasure_other:exercise_other_org',
              ],
              practiceAssignments: [
                'sandbox:org_real_store_erasure:session_other_user',
                'sandbox:org_real_store_erasure_other:session_other_org',
              ],
            };
      expect(remaining).toEqual(expected);
    }
    // The Speaking provider step has no contract here (#288), so the steps it
    // holds never ran and their subject rows survive.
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
        ).toBe('held');
      }
    }
  });

  type Runtime = ReturnType<typeof createFixturePrismaClient>;

  /**
   * Every erased Postgres store gets a row for each subject. Rows are
   * written through the real repositories or Prisma models, and deterministic
   * IDs carry the subject's label so the leftovers are readable.
   */
  async function seedEveryStore(
    runtime: Runtime,
    subjects: typeof SUBJECTS,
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
      await runtime.$executeRawUnsafe(
        `INSERT INTO usage_records (
           request_id, organization_id, api_key_id, actor_id, service,
           operation, environment, outcome, http_status, billable_requests,
           metering_status, total_ms, created_at)
         VALUES ($1, $2, $3, $4, 'writing', 'writing.task2.grade',
           $5, 'success', 200, 1, 'complete', 10, now())`,
        `usage_${label}`,
        organizationId,
        `ak_${organizationId}`,
        endUserId,
        environment,
      );
      await storeChartUpload(
        {
          query: async (text, values) =>
            await runtime.$queryRawUnsafe(text, ...values),
        },
        { organizationId, endUserId, environment, status: 'published' },
        new Date(),
      );
      const audioId = `aud_${ulid()}`;
      await runtime.speakingAudioAsset.create({
        data: {
          id: audioId,
          organizationId,
          endUserId,
          environment,
          objectKey: `orgs/${organizationId}/speaking/${audioId}/original`,
          contentType: 'audio/wav',
          byteSize: 1_024,
          acceptedAt: new Date(Date.now() - 3_600_000),
          retentionExpiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      // Speaking jobs and result ownership are held by the Speaking provider
      // step (#288), so the sweep cannot reach their rows; the test asserts
      // they stay held and their rows survive.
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
        // A finished job is not live, so the usage step's gate lets it run;
        // the jobs step itself stays held by the Speaking provider step.
        await runtime.speakingGradingJob.updateMany({
          where: { organizationId, endUserId },
          data: { status: 'succeeded', completedAt: new Date() },
        });
      }
      await runtime.speakingV2ResultOwnership.create({
        data: {
          organizationId,
          environment,
          endUserId,
          kind: 'response',
          id: label,
        },
      });
      const sessionId = `session_${label}`;
      const owner = { environment, organizationId, endUserId };
      await runtime.writingPracticeExercise.create({
        data: {
          exerciseId: `exercise_${label}`,
          ...owner,
          sessionId,
          exerciseIndex: 1,
          meta: {},
          exercise: [],
          plannedTypes: [],
        },
      });
      await runtime.writingPracticeAttempt.create({
        data: {
          attemptId: `attempt_${label}`,
          exerciseId: `exercise_${label}`,
          ...owner,
          answersFormat: 'by-question-number',
          answers: {},
          verifiedScore: { correct_count: 1, total: 1 },
          serverReceiptTime: new Date(),
          status: 'verified',
        },
      });
      await runtime.writingPracticeGrade.create({
        data: {
          gradeId: `grade_${label}`,
          exerciseId: `exercise_${label}`,
          ...owner,
          questionNo: 1,
          answerSha256: 'a'.repeat(64),
          outcome: 'succeeded',
          score: 5,
          feedback: 'ok',
          createdAt: new Date(),
        },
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
    const rows = async (sql: string, column: string) =>
      (
        await runtime.$queryRawUnsafe<readonly Record<string, unknown>[]>(
          sql,
          organizations,
        )
      )
        .map((row) => `${database}:${String(row[column])}`)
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
