import { APP_FILTER } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import { createAppFastifyErrorOptions } from '@/common/http/transport/framework-error-responses';
import { generateRequestId } from '@/common/request-context/request-id';
import type { RetainedWritingExerciseResponse } from '@/contracts/writing/v2/exercises';
import { WritingEmbedGradeResponseEnvelopeSchema } from '@/contracts/writing/v2/writing-embed-session';
import type {
  GradedAdmissionDecision,
  GradedAdmissionRequest,
} from '@/modules/gateway/admission/application/graded-admission.port';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import type { OperationDispatcherPort } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import { createAdmissionGate } from '@/modules/gateway/graded-request/application/admission-gate.port';
import { GradedPipelineEngine } from '@/modules/gateway/graded-request/application/graded-pipeline-engine';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { GRADED_PIPELINE_ENGINE } from '@/modules/gateway/public/graded-pipeline';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  API_KEY_AUTHENTICATOR,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import { writeRequestCompletion } from '@/modules/metering/public/http-hooks';
import { HttpExceptionFilter } from '@/modules/metering/shared/presentation/http-exception.filter';
import { MeteringService } from '@/modules/metering/usage-recording/application/metering.service';
import { METERING_FINALIZER } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type {
  UsageRecord,
  UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { END_USER_ERASURE_FENCE } from '@/modules/privacy/public/end-user-erasure-fence';
import {
  EMBED_SESSION_GRADE_WINDOW_MS,
  embedSessionGradeLeaseMs,
} from '@/modules/writing/grading/application/embed-session/writing-embed-grade-reservation.port';
import { WritingEmbedSessionGrades } from '@/modules/writing/grading/application/embed-session/writing-embed-session-grades';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { RecordWritingPracticeGrade } from '@/modules/writing/grading/application/record-writing-practice-grade';
import { WRITING_EMBED_CONFIG_REPOSITORY } from '@/modules/writing/grading/application/writing-embed-config.port';
import {
  WritingPracticeAttemptRecorder,
  scopeEmbedSessionIdempotencyKey,
} from '@/modules/writing/grading/application/writing-practice-attempt-recorder';
import { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingEmbedConfig } from '@/modules/writing/grading/domain/writing-embed-config';
import { WritingEmbedSessionGradeController } from '@/modules/writing/grading/presentation/embed-session/writing-embed-session-grade.controller';
import { WritingEmbedSessionController } from '@/modules/writing/grading/presentation/writing-embed-session.controller';
import { InMemoryWritingEmbedGradeReservationRepository } from '@/modules/writing/grading/testing/in-memory-writing-embed-grade-reservation.repository';
import { InMemoryWritingPracticeAttemptRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-attempt.repository';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { InMemoryWritingPracticeGradeRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-grade.repository';
import { fixtureJson } from '../../../../../../test/support/fixtures/json-fixtures';
import { registerTestHttpApplication } from '../../../../../../test/support/http/register-test-http-application';
import { useTestRuntimeConfiguration } from '../../../../../../test/support/runtime/test-runtime-configuration';

const STORED_GRADE = 'writing.practiceExercises.grades.create' as const;
const TOKEN_A = 'a'.repeat(43);
const TOKEN_B = 'b'.repeat(43);
const OTHER_ORG_TOKEN = 'c'.repeat(43);
const EXERCISE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_EXERCISE_ID = '22222222-2222-4222-8222-222222222222';
const API_KEY_HASH = 'd'.repeat(64);
const OTHER_API_KEY_HASH = 'e'.repeat(64);

const owner = {
  environment: 'sandbox' as const,
  organizationId: 'org_embed_grade',
  endUserId: 'learner_embed_grade',
};
const otherOwner = {
  environment: 'sandbox' as const,
  organizationId: 'org_other_owner',
  endUserId: 'learner_other',
};
const sessionA: WritingEmbedSession = {
  ...owner,
  tokenHash: '1'.repeat(64),
  apiKeyHash: API_KEY_HASH,
  exerciseId: EXERCISE_ID,
  embedId: 'embed_grade',
  parentOrigin: 'https://parent.example',
  expiresAt: new Date(Date.now() + 60_000),
};
const sessionB: WritingEmbedSession = {
  ...sessionA,
  tokenHash: '2'.repeat(64),
};
const otherOwnerSession: WritingEmbedSession = {
  ...otherOwner,
  tokenHash: '3'.repeat(64),
  apiKeyHash: OTHER_API_KEY_HASH,
  exerciseId: EXERCISE_ID,
  embedId: 'embed_other',
  parentOrigin: 'https://other.example',
  expiresAt: new Date(Date.now() + 60_000),
};
const embedConfig: WritingEmbedConfig = {
  embedId: sessionA.embedId,
  organizationId: owner.organizationId,
  environment: 'sandbox',
  origins: [sessionA.parentOrigin],
};
const otherEmbedConfig: WritingEmbedConfig = {
  embedId: otherOwnerSession.embedId,
  organizationId: otherOwner.organizationId,
  environment: 'sandbox',
  origins: [otherOwnerSession.parentOrigin],
};
const apiKey: AuthenticatedApiKey = {
  organizationId: owner.organizationId,
  apiKeyId: 'key_embed_grade',
  environment: 'sandbox',
  scopes: ['writing.exercise'],
  rateLimitRpm: 100,
  sandboxRateLimitRpm: 5,
  maxConcurrent: 10,
  monthlyRequestQuota: 100,
  hardStopOnQuota: true,
  allowedEnvironments: ['sandbox'],
};
const otherApiKey: AuthenticatedApiKey = {
  ...apiKey,
  organizationId: otherOwner.organizationId,
  apiKeyId: 'key_other_owner',
};

function fixtureData(name: string): RetainedWritingExerciseResponse {
  const body = fixtureJson('ai-writing', name);
  if (typeof body !== 'object' || body === null || !('data' in body)) {
    throw new Error('bad fixture');
  }
  return structuredClone(body.data) as RetainedWritingExerciseResponse;
}

class InMemoryUsageRepository implements UsageRepositoryPort {
  readonly records: UsageRecord[] = [];

  async insert(record: UsageRecord): Promise<void> {
    this.records.push(record);
  }
}

interface HarnessOptions {
  readonly exerciseType?: 'short_writing' | 'long_writing';
  readonly quotaExhausted?: boolean;
  readonly dispatchImpl?: (
    callIndex: number,
    input: unknown,
    signal: AbortSignal,
  ) => Promise<{
    readonly score: number;
    readonly feedback: string;
    readonly outcome?: 'succeeded' | 'failed';
  }>;
  readonly catalogTimeoutMs?: number;
}

async function createHarness(options: HarnessOptions = {}) {
  const exerciseType = options.exerciseType ?? 'short_writing';
  const fixture = fixtureData(
    exerciseType === 'long_writing'
      ? 'longwriting.response.json'
      : 'micro-short_writing.response.json',
  );
  const exercises = new InMemoryWritingPracticeExerciseRepository();
  exercises.insert({
    ...owner,
    exerciseId: EXERCISE_ID,
    sessionId: '33333333-3333-4333-8333-333333333333',
    exerciseIndex: 1,
    meta: fixture.meta,
    exercise: fixture.exercise,
    plannedTypes: [exerciseType],
  });
  exercises.insert({
    ...owner,
    exerciseId: OTHER_EXERCISE_ID,
    sessionId: '44444444-4444-4444-8444-444444444444',
    exerciseIndex: 1,
    meta: fixture.meta,
    exercise: fixture.exercise,
    plannedTypes: [exerciseType],
  });

  const snapshots = new WritingPracticeExerciseSnapshots(exercises);
  const attempts = new InMemoryWritingPracticeAttemptRepository();
  const grades = new InMemoryWritingPracticeGradeRepository();
  const reservations = new InMemoryWritingEmbedGradeReservationRepository();
  const idempotencyRepository = new InMemoryIdempotencyRepository();
  const idempotency = new IdempotencyService(idempotencyRepository);
  const usageRepository = new InMemoryUsageRepository();
  const metering = new MeteringService(
    usageRepository,
    undefined,
    {
      increment: jest.fn(async () => 'counted' as const),
      release: jest.fn(async () => undefined),
    },
    OPERATION_CATALOG,
  );
  const attemptRecorder = new WritingPracticeAttemptRecorder(
    idempotency,
    snapshots,
    attempts,
    grades,
  );
  const practiceGradeRecords = new RecordWritingPracticeGrade(
    grades,
    snapshots,
  );
  const sessions = new WritingEmbedSessions(
    { findConfig: jest.fn(async () => embedConfig) } as never,
    snapshots,
    {
      insert: jest.fn(),
      find: jest.fn(async (hash: string) =>
        hash === sessionA.tokenHash
          ? sessionA
          : hash === sessionB.tokenHash
            ? sessionB
            : hash === otherOwnerSession.tokenHash
              ? otherOwnerSession
              : undefined,
      ),
      deleteExpired: jest.fn(),
    },
    attempts,
    { enabled: true },
    attemptRecorder,
  );
  jest
    .spyOn(sessions, 'find')
    .mockImplementation(async (rawToken: string) =>
      rawToken === TOKEN_A
        ? sessionA
        : rawToken === TOKEN_B
          ? sessionB
          : rawToken === OTHER_ORG_TOKEN
            ? otherOwnerSession
            : undefined,
    );
  const sessionGrades = new WritingEmbedSessionGrades(
    sessions,
    practiceGradeRecords,
    reservations,
  );

  const dispatchCalls: {
    readonly index: number;
    readonly input: unknown;
  }[] = [];
  let quotaExhausted = options.quotaExhausted ?? false;
  const admissionCalls: GradedAdmissionRequest[] = [];
  const rateLimitCalls: unknown[] = [];

  const dispatcher: OperationDispatcherPort = {
    dispatch: jest.fn(async (operation, input, context) => {
      const index = dispatchCalls.length;
      dispatchCalls.push({ index, input });
      const produced =
        options.dispatchImpl !== undefined
          ? await options.dispatchImpl(index, input, context.signal)
          : { score: 8, feedback: 'Clear structure and grammar.' };
      return {
        operation,
        downstreamMs: 25,
        data: {
          grade_id: '',
          exercise_id: EXERCISE_ID,
          question_no: 1,
          score: produced.score,
          feedback: produced.feedback,
          created_at: '',
          answer_sha256: 'f'.repeat(64),
          outcome: produced.outcome ?? 'succeeded',
        },
      };
    }),
  } as OperationDispatcherPort;

  const catalog =
    options.catalogTimeoutMs === undefined
      ? OPERATION_CATALOG
      : {
          ...OPERATION_CATALOG,
          [STORED_GRADE]: {
            ...OPERATION_CATALOG[STORED_GRADE],
            timeoutMs: options.catalogTimeoutMs,
          },
        };
  const orchestrator = new GradingOrchestrator(
    dispatcher,
    idempotency,
    catalog,
  );
  const gate = createAdmissionGate({
    admission: {
      consume: async (
        request: GradedAdmissionRequest,
      ): Promise<GradedAdmissionDecision> => {
        admissionCalls.push(request);
        if (quotaExhausted) {
          return { stage: 'quota', quota: 1 };
        }
        return {
          stage: 'admitted',
          rate: {
            limit: request.rateLimitRpm,
            remaining: 99,
            resetInMs: 1_000,
          },
        };
      },
    },
    concurrencyLimiter: {
      acquire: async () => ({
        allowed: true as const,
        lease: { release: async () => undefined },
      }),
    },
    operationSuspension: { isSuspended: async () => false },
    recordSuspensionRefusal: jest.fn(),
  });
  const pipeline = new GradedPipelineEngine(
    orchestrator,
    metering,
    gate,
    idempotency,
    { count: async () => 0 },
  );

  const moduleRef = await Test.createTestingModule({
    controllers: [
      WritingEmbedSessionController,
      WritingEmbedSessionGradeController,
    ],
    providers: [
      { provide: WritingEmbedSessions, useValue: sessions },
      { provide: WritingEmbedSessionGrades, useValue: sessionGrades },
      { provide: GRADED_PIPELINE_ENGINE, useValue: pipeline },
      { provide: METERING_FINALIZER, useValue: metering },
      {
        provide: REQUEST_ENVIRONMENT_CONFIG,
        useValue: useTestRuntimeConfiguration({
          NODE_ENV: 'test',
          AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
          AIHUB_SANDBOX_HOST: 'sandbox.test',
          AIHUB_WRITING_EMBED_SESSIONS_ENABLED: 'true',
        }),
      },
      {
        provide: API_KEY_AUTHENTICATOR,
        useValue: {
          authenticateByHash: jest.fn(async ({ hash }: { hash: string }) =>
            hash === OTHER_API_KEY_HASH ? otherApiKey : apiKey,
          ),
        },
      },
      {
        provide: WRITING_EMBED_CONFIG_REPOSITORY,
        useValue: {
          findByEmbedId: jest.fn(async (id: string) =>
            id === otherEmbedConfig.embedId ? otherEmbedConfig : embedConfig,
          ),
        },
      },
      {
        provide: END_USER_ERASURE_FENCE,
        useValue: { isFenced: jest.fn(async () => false) },
      },
      {
        provide: RATE_LIMITER,
        useValue: {
          consume: jest.fn(async (req: unknown) => {
            rateLimitCalls.push(req);
            return { allowed: true };
          }),
        },
      },
      { provide: APP_FILTER, useClass: HttpExceptionFilter },
    ],
  }).compile();

  const app: NestFastifyApplication =
    moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({
        ...createAppFastifyErrorOptions(writeRequestCompletion),
        genReqId: () => generateRequestId(),
      }),
      { bufferLogs: true },
    );
  registerTestHttpApplication(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return {
    app,
    exercises,
    grades,
    attempts,
    reservations,
    idempotencyRepository,
    idempotency,
    practiceGradeRecords,
    orchestrator,
    usageRepository,
    dispatchCalls,
    admissionCalls,
    rateLimitCalls,
    setQuotaExhausted: (value: boolean) => {
      quotaExhausted = value;
    },
  };
}

describe('Writing embed session grading (POST /embed/writing-micro/v1/session/grades)', () => {
  it.each(['short_writing', 'long_writing'] as const)(
    'grades %s with exact session envelope, no secret fields, single rate-limit count, and org metering',
    async (exerciseType) => {
      const harness = await createHarness({ exerciseType });
      try {
        const response = await harness.app.inject({
          method: 'POST',
          url: `/embed/writing-micro/v1/session/grades?exercise_id=${OTHER_EXERCISE_ID}`,
          headers: {
            authorization: `Bearer ${TOKEN_A}`,
            'idempotency-key': 'grade-action-1',
          },
          payload: { question_no: 1, user_answer: 'My writing answer.' },
        });
        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        const body = response.json<{
          data: Record<string, unknown>;
          meta: { request_id: string };
        }>();
        expect(Value.Check(WritingEmbedGradeResponseEnvelopeSchema, body)).toBe(
          true,
        );
        expect(Object.keys(body.data).sort()).toEqual([
          'created_at',
          'exercise_id',
          'feedback',
          'grade_id',
          'question_no',
          'score',
        ]);
        expect(body.data).toMatchObject({
          exercise_id: EXERCISE_ID,
          question_no: 1,
          score: 8,
          feedback: 'Clear structure and grammar.',
        });
        expect(Object.keys(body.meta)).toEqual(['request_id']);
        const serialized = JSON.stringify(body);
        for (const forbidden of [
          'answer_sha256',
          'outcome',
          'sample_answer',
          'ai_grading_rubric',
          'explanation',
          '"correct"',
          '"note"',
        ]) {
          expect(serialized).not.toContain(forbidden);
        }

        // Only WritingEmbedSessionGuard's 30-RPM per-session check hits RATE_LIMITER;
        // Organization rate limit runs once inside GradedPipelineEngine with Sandbox 5-RPM cap.
        expect(harness.rateLimitCalls).toHaveLength(1);
        expect(harness.rateLimitCalls[0]).toMatchObject({
          rateLimitRpm: 30,
        });
        expect(harness.admissionCalls).toHaveLength(1);
        expect(harness.admissionCalls[0]).toMatchObject({
          organizationId: owner.organizationId,
          apiKeyId: apiKey.apiKeyId,
          sandboxRateLimitRpm: 5,
        });
        expect(harness.usageRepository.records).toHaveLength(1);
        expect(harness.usageRepository.records[0]).toMatchObject({
          organizationId: owner.organizationId,
          operation: STORED_GRADE,
          outcome: 'success',
          billableRequests: 1,
        });

        const rejectedBody = await harness.app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/grades',
          headers: {
            authorization: `Bearer ${TOKEN_A}`,
            'idempotency-key': 'bad-body-key',
          },
          payload: {
            question_no: 1,
            user_answer: 'Attempt.',
            exercise_id: OTHER_EXERCISE_ID,
          },
        });
        expect(rejectedBody.statusCode).toBe(400);
        const missingKey = await harness.app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/grades',
          headers: { authorization: `Bearer ${TOKEN_A}` },
          payload: { question_no: 1, user_answer: 'Attempt.' },
        });
        expect(missingKey.statusCode).toBe(400);
        expect(harness.dispatchCalls).toHaveLength(1);
      } finally {
        await harness.app.close();
      }
    },
  );

  it('enforces 5 grades per question per 24h across sessions, excludes replays, and leaves other questions and API key unlimited', async () => {
    const harness = await createHarness();
    const baseMs = Date.parse('2026-12-27T01:00:00.000Z');
    harness.reservations.setNow(new Date(baseMs));
    try {
      for (let index = 0; index < 5; index += 1) {
        harness.reservations.setNow(new Date(baseMs + index * 1_000));
        const res = await harness.app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/grades',
          headers: {
            authorization: `Bearer ${index % 2 === 0 ? TOKEN_A : TOKEN_B}`,
            'idempotency-key': `limit-key-${index}`,
          },
          payload: { question_no: 1, user_answer: `Answer ${index}` },
        });
        expect(res.statusCode).toBe(200);
      }
      expect(harness.dispatchCalls).toHaveLength(5);

      harness.reservations.setNow(new Date(baseMs + 60_000));
      const refused = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'limit-key-5',
        },
        payload: { question_no: 1, user_answer: 'Answer 5' },
      });
      expect(refused.statusCode).toBe(429);
      expect(refused.headers['retry-after']).toBe(
        String(Math.ceil((EMBED_SESSION_GRADE_WINDOW_MS - 60_000) / 1_000)),
      );
      expect(refused.json<unknown>()).toMatchObject({
        error: { code: 'RATE_LIMITED' },
      });
      expect(harness.dispatchCalls).toHaveLength(5);
      expect(harness.grades.gradeCount).toBe(5);
      expect(harness.usageRepository.records[5]).toMatchObject({
        outcome: 'client_error',
        billableRequests: 0,
      });

      // Replay past the limit still succeeds without dispatching or billing again.
      const replay = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_B}`,
          'idempotency-key': 'limit-key-0',
        },
        payload: { question_no: 1, user_answer: 'Answer 0' },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.headers['idempotent-replay']).toBe('true');
      expect(harness.dispatchCalls).toHaveLength(5);
      expect(harness.usageRepository.records[6]).toMatchObject({
        outcome: 'success',
        billableRequests: 0,
      });

      // Question 2 is independent of question 1.
      const question2 = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'q2-key',
        },
        payload: { question_no: 2, user_answer: 'Answer for question 2' },
      });
      expect(question2.statusCode).toBe(200);
      expect(harness.dispatchCalls).toHaveLength(6);

      // The API-key grade route uses RecordWritingPracticeGrade directly without session reservations.
      await expect(
        harness.practiceGradeRecords.run(
          {
            owner,
            exerciseId: EXERCISE_ID,
            questionNo: 1,
            userAnswer: 'API key answer',
            idempotencyKey: 'limit-key-0',
          },
          async (_input, completionWrite) =>
            await completionWrite({
              operation: STORED_GRADE,
              downstreamMs: 10,
              data: { outcome: 'succeeded', score: 9, feedback: 'Great.' },
            })(undefined, 'api-res-1'),
        ),
      ).resolves.toMatchObject({ data: { score: 9 } });

      // After the oldest consumed reservation ages past 24 hours, question 1 accepts again.
      harness.reservations.setNow(
        new Date(baseMs + EMBED_SESSION_GRADE_WINDOW_MS),
      );
      const reopened = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'limit-key-5',
        },
        payload: { question_no: 1, user_answer: 'Answer 5' },
      });
      expect(reopened.statusCode).toBe(200);
      expect(harness.dispatchCalls).toHaveLength(7);
    } finally {
      await harness.app.close();
    }
  });

  it('allows only 5 concurrent requests at the limit to reserve and dispatch', async () => {
    let inFlight = 0;
    let releaseBatch: (() => void) | undefined;
    const batchGate = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    const harness = await createHarness({
      dispatchImpl: async () => {
        inFlight += 1;
        if (inFlight === 5) {
          releaseBatch?.();
        }
        await batchGate;
        return { score: 7, feedback: 'Good effort.' };
      },
    });
    try {
      const responses = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          harness.app.inject({
            method: 'POST',
            url: '/embed/writing-micro/v1/session/grades',
            headers: {
              authorization: `Bearer ${index % 2 === 0 ? TOKEN_A : TOKEN_B}`,
              'idempotency-key': `concurrent-key-${index}`,
            },
            payload: { question_no: 1, user_answer: `Parallel ${index}` },
          }),
        ),
      );
      const statuses = responses.map((res) => res.statusCode);
      expect(statuses.filter((code) => code === 200)).toHaveLength(5);
      expect(statuses.filter((code) => code === 429)).toHaveLength(5);
      expect(harness.dispatchCalls).toHaveLength(5);
      expect(harness.grades.gradeCount).toBe(5);
      expect(
        harness.reservations.all().every((row) => row.state === 'consumed'),
      ).toBe(true);
    } finally {
      await harness.app.close();
    }
  });

  it('releases reservations for failed unbilled provider grades and malformed 200 responses', async () => {
    const harness = await createHarness({
      dispatchImpl: async (index) => {
        if (index === 0) {
          throw new AppError({
            code: 'AI_SERVICE_TIMEOUT',
            message: 'provider timeout',
            retryable: true,
          });
        }
        if (index === 1) {
          throw new AppError({
            code: 'AI_SERVICE_CONTRACT_VIOLATION',
            message: 'bad provider shape',
            retryable: false,
          });
        }
        if (index === 2) {
          return { score: 8, feedback: 'Bad outcome.', outcome: 'failed' };
        }
        return { score: 8, feedback: 'Valid grade.' };
      },
    });
    try {
      const timeoutRes = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'fail-timeout',
        },
        payload: { question_no: 1, user_answer: 'A' },
      });
      expect(timeoutRes.statusCode).toBe(504);

      const contractRes = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'fail-contract',
        },
        payload: { question_no: 1, user_answer: 'B' },
      });
      expect(contractRes.statusCode).toBe(502);

      const malformedRes = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'fail-malformed',
        },
        payload: { question_no: 1, user_answer: 'C' },
      });
      expect(malformedRes.statusCode).toBe(500);

      expect(harness.reservations.reservationCount).toBe(0);

      for (let slot = 0; slot < 5; slot += 1) {
        const ok = await harness.app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/grades',
          headers: {
            authorization: `Bearer ${TOKEN_A}`,
            'idempotency-key': `ok-after-fails-${slot}`,
          },
          payload: { question_no: 1, user_answer: `Valid ${slot}` },
        });
        expect(ok.statusCode).toBe(200);
      }
      expect(harness.reservations.reservationCount).toBe(5);
    } finally {
      await harness.app.close();
    }
  });

  it('does not dispatch or bill twice when a timed-out request is retried with the same key', async () => {
    let releaseProvider: (() => void) | undefined;
    const providerGate = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const harness = await createHarness({
      catalogTimeoutMs: 60,
      dispatchImpl: async () => {
        await providerGate;
        return { score: 9, feedback: 'Finished after client timeout.' };
      },
    });
    try {
      const first = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'slow-grade-key',
        },
        payload: { question_no: 1, user_answer: 'Slow essay.' },
      });
      expect(first.statusCode).toBe(504);
      expect(harness.dispatchCalls).toHaveLength(1);
      expect(harness.reservations.all()[0]?.state).toBe('reserved');

      // While the first attempt is still running in background, retrying conflicts without redispatch.
      const inFlightRetry = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'slow-grade-key',
        },
        payload: { question_no: 1, user_answer: 'Slow essay.' },
      });
      expect(inFlightRetry.statusCode).toBe(409);
      expect(inFlightRetry.json<unknown>()).toMatchObject({
        error: { code: 'IDEMPOTENCY_CONFLICT' },
      });
      expect(harness.dispatchCalls).toHaveLength(1);

      let markCompleted: (() => void) | undefined;
      const completedGate = new Promise<void>((resolve) => {
        markCompleted = resolve;
      });
      const originalComplete = harness.idempotencyRepository.complete.bind(
        harness.idempotencyRepository,
      );
      jest
        .spyOn(harness.idempotencyRepository, 'complete')
        .mockImplementation(async (input) => {
          const result = await originalComplete(input);
          markCompleted?.();
          return result;
        });

      releaseProvider?.();
      await completedGate;

      expect(harness.reservations.all()[0]?.state).toBe('consumed');

      const completedRetry = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'slow-grade-key',
        },
        payload: { question_no: 1, user_answer: 'Slow essay.' },
      });
      expect(completedRetry.statusCode).toBe(200);
      expect(completedRetry.headers['idempotent-replay']).toBe('true');
      expect(
        completedRetry.json<{ data: { score: number } }>().data.score,
      ).toBe(9);
      expect(harness.dispatchCalls).toHaveLength(1);
      expect(harness.reservations.reservationCount).toBe(1);
      expect(
        harness.usageRepository.records[
          harness.usageRepository.records.length - 1
        ],
      ).toMatchObject({ billableRequests: 0 });
    } finally {
      releaseProvider?.();
      await harness.app.close();
    }
  });

  it('refuses exhausted Organization quota without reserving or dispatching, while allowing completed replay', async () => {
    const harness = await createHarness();
    try {
      const first = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'before-quota-key',
        },
        payload: { question_no: 1, user_answer: 'Completed before quota.' },
      });
      expect(first.statusCode).toBe(200);

      harness.setQuotaExhausted(true);
      const exhausted = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'after-quota-key',
        },
        payload: { question_no: 1, user_answer: 'Blocked by quota.' },
      });
      expect(exhausted.statusCode).toBe(429);
      expect(exhausted.json<unknown>()).toMatchObject({
        error: { code: 'QUOTA_EXCEEDED' },
      });
      expect(harness.dispatchCalls).toHaveLength(1);
      expect(harness.reservations.reservationCount).toBe(1);

      const replay = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'before-quota-key',
        },
        payload: { question_no: 1, user_answer: 'Completed before quota.' },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.headers['idempotent-replay']).toBe('true');
      expect(harness.dispatchCalls).toHaveLength(1);
    } finally {
      await harness.app.close();
    }
  });

  it('expires crashed uncommitted reservations after their lease instead of blocking for 24 hours', async () => {
    const harness = await createHarness();
    const baseMs = Date.parse('2026-12-27T01:00:00.000Z');
    const leaseMs = embedSessionGradeLeaseMs(
      OPERATION_CATALOG[STORED_GRADE].timeoutMs,
    );
    harness.reservations.setNow(new Date(baseMs));
    try {
      for (let index = 0; index < 5; index += 1) {
        await harness.reservations.reserve({
          reservationId: `crashed-${index}`,
          owner,
          exerciseId: EXERCISE_ID,
          questionNo: 1,
          limit: 5,
          windowMs: EMBED_SESSION_GRADE_WINDOW_MS,
          leaseMs,
        });
      }

      const blocked = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'blocked-by-crash',
        },
        payload: { question_no: 1, user_answer: 'Wait for lease.' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeLessThanOrEqual(
        Math.ceil(leaseMs / 1_000),
      );

      harness.reservations.setNow(new Date(baseMs + leaseMs + 1));
      const recovered = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'recovered-after-lease',
        },
        payload: { question_no: 1, user_answer: 'After lease expired.' },
      });
      expect(recovered.statusCode).toBe(200);
      expect(harness.dispatchCalls).toHaveLength(1);
    } finally {
      await harness.app.close();
    }
  });

  it('refuses another owner exercise with 401 without reserving or dispatching', async () => {
    const harness = await createHarness();
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${OTHER_ORG_TOKEN}`,
          'idempotency-key': 'other-owner-key',
        },
        payload: { question_no: 1, user_answer: 'Cross-owner attempt.' },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json<unknown>()).toMatchObject({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
        },
      });
      expect(harness.dispatchCalls).toHaveLength(0);
      expect(harness.reservations.reservationCount).toBe(0);
    } finally {
      await harness.app.close();
    }
  });

  it('scopes the browser Idempotency-Key under the exercise so it cannot collide with API-key grading', async () => {
    const harness = await createHarness();
    try {
      await harness.practiceGradeRecords.run(
        {
          owner,
          exerciseId: EXERCISE_ID,
          questionNo: 1,
          userAnswer: 'Backend answer.',
          idempotencyKey: 'shared-raw-key',
        },
        async (_input, completionWrite) =>
          await harness.idempotency.execute(
            {
              organizationId: owner.organizationId,
              operation: STORED_GRADE,
              environment: 'sandbox',
              idempotencyKey: 'shared-raw-key',
              actorId: owner.endUserId,
              requestBody: { exercise_id: EXERCISE_ID },
              requestId: 'req_api',
              timeoutMs: 10_000,
              signal: new AbortController().signal,
              deadlineAt: new Date(Date.now() + 10_000),
              completionWrite,
            },
            async () => ({
              operation: STORED_GRADE,
              downstreamMs: 10,
              data: { outcome: 'succeeded', score: 6, feedback: 'API grade.' },
            }),
            (value) => value,
          ),
      );

      const browserRes = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'shared-raw-key',
        },
        payload: { question_no: 1, user_answer: 'Browser answer.' },
      });
      expect(browserRes.statusCode).toBe(200);
      expect(browserRes.headers['idempotent-replay']).toBeUndefined();
      expect(browserRes.json<{ data: { score: number } }>().data.score).toBe(8);
      expect(harness.dispatchCalls).toHaveLength(1);
      expect(
        scopeEmbedSessionIdempotencyKey(EXERCISE_ID, 'shared-raw-key'),
      ).toMatch(/^embed:11111111-1111-4111-8111-111111111111:[0-9a-f]{64}$/);
    } finally {
      await harness.app.close();
    }
  });

  it('verifies a writing attempt against session grades and keeps the 20-attempt limit', async () => {
    const harness = await createHarness({ exerciseType: 'long_writing' });
    try {
      const answer = 'A focused paragraph with consistent agreement.';
      const unverified = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'attempt-before-grade',
        },
        payload: { answers: { '1': answer } },
      });
      expect(unverified.statusCode).toBe(200);
      expect(
        unverified.json<{ data: { status: string; score: unknown } }>().data,
      ).toMatchObject({
        status: 'unverified',
        score: null,
      });

      const graded = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'grade-for-attempt',
        },
        payload: { question_no: 1, user_answer: answer },
      });
      expect(graded.statusCode).toBe(200);

      const verified = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'attempt-after-grade',
        },
        payload: { answers: { '1': answer } },
      });
      expect(verified.statusCode).toBe(200);
      expect(
        verified.json<{
          data: { status: string; score: { aggregate: number } };
        }>().data,
      ).toMatchObject({
        status: 'verified',
        score: { aggregate: 8 },
      });

      const view = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${TOKEN_A}` },
      });
      expect(view.statusCode).toBe(200);
      const viewData = view.json<{
        data: { attempts: { status: string; score: unknown }[] };
      }>().data;
      expect(viewData.attempts.map((a) => a.score)).toEqual(
        expect.arrayContaining([{ aggregate: 8 }, null]),
      );

      for (let index = 2; index < 20; index += 1) {
        const res = await harness.app.inject({
          method: 'POST',
          url: '/embed/writing-micro/v1/session/attempts',
          headers: {
            authorization: `Bearer ${TOKEN_A}`,
            'idempotency-key': `attempt-fill-${index}`,
          },
          payload: { answers: { '1': answer } },
        });
        expect(res.statusCode).toBe(200);
      }
      const limited = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/attempts',
        headers: {
          authorization: `Bearer ${TOKEN_A}`,
          'idempotency-key': 'attempt-over-limit',
        },
        payload: { answers: { '1': answer } },
      });
      expect(limited.statusCode).toBe(429);
    } finally {
      await harness.app.close();
    }
  });
});
