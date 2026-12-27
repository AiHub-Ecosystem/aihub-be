import type { ExecutionContext } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { TASK1_SAMPLE_IMAGE_URL } from '@/catalog/operations/operation-catalog';
import { AppError, timeoutError } from '@/common/errors/app-error';
import { createAppFastifyErrorOptions } from '@/common/http/transport/framework-error-responses';
import { generateRequestId } from '@/common/request-context/request-id';
import type { PracticeSessionExerciseResponse } from '@/contracts/writing/v2/exercises';
import { CreateWritingEmbedSessionRequestSchema } from '@/contracts/writing/v2/writing-embed-session';
import type {
  GradedAdmissionDecision,
  GradedAdmissionRequest,
} from '@/modules/gateway/admission/application/graded-admission.port';
import {
  RATE_LIMITER,
  type RateLimiterPort,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import { createAdmissionGate } from '@/modules/gateway/graded-request/application/admission-gate.port';
import { GradedPipelineEngine } from '@/modules/gateway/graded-request/application/graded-pipeline-engine';
import type {
  CommandFor,
  GradingOrchestratorPort,
} from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import { GRADED_PIPELINE_ENGINE } from '@/modules/gateway/public/graded-pipeline';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import type { AuthenticatedApiKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { ApiKeyGuard } from '@/modules/identity/api-keys/presentation/guards/api-key.guard';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { UserIdentityGuard } from '@/modules/identity/shared/presentation/user-identity/user-identity.guard';
import { writeRequestCompletion } from '@/modules/metering/public/http-hooks';
import { openMeteringEvidence } from '@/modules/metering/public/metering-evidence';
import { HttpExceptionFilter } from '@/modules/metering/shared/presentation/http-exception.filter';
import { MeteringService } from '@/modules/metering/usage-recording/application/metering.service';
import { METERING_FINALIZER } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type {
  UsageRecord,
  UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import {
  WRITING_PRACTICE_EXERCISE_SNAPSHOTS,
  WritingPracticeExerciseSnapshots,
} from '@/modules/writing/grading/application/writing-practice-exercise.service';
import type { WritingEmbedConfig } from '@/modules/writing/grading/domain/writing-embed-config';
import { CreateWritingEmbedSessionController } from '@/modules/writing/grading/presentation/create-writing-embed-session.controller';
import { InMemoryWritingPracticeAttemptRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-attempt.repository';
import { InMemoryWritingPracticeExerciseRepository } from '@/modules/writing/grading/testing/in-memory-writing-practice-exercise.repository';
import { fixtureJson } from '../../../../../test/support/fixtures/json-fixtures';
import { registerTestHttpApplication } from '../../../../../test/support/http/register-test-http-application';

const SESSION_EXERCISE_CREATE =
  'writing.v2.practice-sessions.micro-exercises.create' as const;

const owner = {
  environment: 'sandbox' as const,
  organizationId: 'org_embed_create',
  endUserId: 'learner_embed_create',
};
const embed: WritingEmbedConfig = {
  embedId: 'embed_create',
  organizationId: owner.organizationId,
  environment: 'sandbox',
  origins: ['https://parent.example'],
};
const apiKeyHash = 'cd'.repeat(32);
const key: AuthenticatedApiKey = {
  organizationId: owner.organizationId,
  apiKeyId: 'key_embed_create',
  environment: 'sandbox',
  scopes: ['writing.exercise'],
  rateLimitRpm: 100,
  sandboxRateLimitRpm: 100,
  maxConcurrent: 2,
  monthlyRequestQuota: 1,
  hardStopOnQuota: true,
  allowedEnvironments: ['sandbox'],
};

const validNewExerciseBody = {
  topic: 'Climate change',
  writing_task: 2 as const,
  criterion: 'task_response' as const,
  error_code: 'TR01',
};

function exerciseFixture(name: string): PracticeSessionExerciseResponse {
  const body = fixtureJson('ai-writing', name);
  if (typeof body !== 'object' || body === null || !('data' in body)) {
    throw new Error('bad Writing fixture');
  }
  return structuredClone(body.data) as PracticeSessionExerciseResponse;
}

class InMemoryUsageRepository implements UsageRepositoryPort {
  readonly records: UsageRecord[] = [];

  async insert(record: UsageRecord): Promise<void> {
    this.records.push(record);
  }
}

interface HarnessOptions {
  readonly enabled?: boolean;
  readonly origins?: readonly string[];
  readonly quotaExhausted?: boolean;
  readonly rateDecision?: GradedAdmissionDecision;
  readonly response?: () => PracticeSessionExerciseResponse;
  readonly dispatchError?: () => AppError;
  readonly issueError?: () => Error;
  readonly onSend?: (activePermits: number) => void;
}

async function createHarness(options: HarnessOptions = {}) {
  const exercises = new InMemoryWritingPracticeExerciseRepository();
  const snapshots = new WritingPracticeExerciseSnapshots(exercises);
  const attempts = new InMemoryWritingPracticeAttemptRepository();
  const idempotencyRepository = new InMemoryIdempotencyRepository();
  const idempotency = new IdempotencyService(idempotencyRepository);
  const usageRepository = new InMemoryUsageRepository();
  let acquiredPermits = 0;
  let releasedPermits = 0;
  let issueError = options.issueError;
  const metering = new MeteringService(usageRepository, undefined, {
    increment: async () => 'counted',
    release: async () => undefined,
  });

  const insertedSessions: WritingEmbedSession[] = [];
  const embedSessions = new WritingEmbedSessions(
    {
      findConfig: jest.fn(async () => ({
        ...embed,
        origins: options.origins ?? embed.origins,
      })),
    } as never,
    snapshots,
    {
      insert: jest.fn(async (row: WritingEmbedSession) => {
        if (issueError !== undefined) throw issueError();
        insertedSessions.push(row);
      }),
      find: jest.fn(async (hash: string) =>
        insertedSessions.find((row) => row.tokenHash === hash),
      ),
      deleteExpired: jest.fn(async () => 0),
    },
    attempts,
    { enabled: options.enabled ?? true },
    { execute: jest.fn() } as never,
  );

  const dispatchCalls: {
    session_id: string;
    exercise_index: number;
    topic: string;
  }[] = [];
  const admissionCalls: GradedAdmissionRequest[] = [];
  let quotaExhausted = options.quotaExhausted ?? false;
  const rateLimitCalls: Parameters<RateLimiterPort['consume']>[0][] = [];

  const orchestrator: GradingOrchestratorPort = {
    async execute(command: CommandFor<typeof SESSION_EXERCISE_CREATE>) {
      if (command.completedReplay !== undefined) {
        const stored = command.completedReplay.responseBody as {
          operation: typeof command.operation;
          data: PracticeSessionExerciseResponse;
          downstreamMs: number;
        };
        const replayResult = {
          operation: command.operation,
          data: stored.data,
          downstreamMs: 0,
          idempotentReplay: true,
        };
        command.onAiServiceResultAvailable?.(replayResult);
        return replayResult;
      }
      const execution = await idempotency.execute(
        {
          organizationId: command.organizationId,
          operation: command.operation,
          environment: 'sandbox',
          actorId: command.userId,
          requestId: command.requestId,
          requestBody: command.input,
          ...(command.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: command.idempotencyKey }),
          signal: command.signal,
          deadlineAt: new Date(Date.now() + 45_000),
          timeoutMs: 45_000,
          ...(command.completionWrite === undefined
            ? {}
            : { completionWrite: command.completionWrite }),
          ...(command.storeMeteringEvidence === undefined
            ? {}
            : {
                storeMeteringEvidence: (
                  result: unknown,
                  completion: 'foreground' | 'background_completion',
                  completedAt: Date,
                ) => {
                  const candidate = result as {
                    readonly downstreamMs: number;
                    readonly usage?: {
                      readonly inputTokens?: number;
                      readonly outputTokens?: number;
                      readonly totalTokens?: number;
                    };
                  };
                  return command.storeMeteringEvidence?.({
                    downstreamMs: candidate.downstreamMs,
                    ...(candidate.usage === undefined
                      ? {}
                      : { usage: candidate.usage }),
                    completion,
                    completedAt,
                  });
                },
              }),
        },
        async () => {
          command.onDispatchStart?.();
          dispatchCalls.push({
            session_id: command.input.session_id,
            exercise_index: command.input.exercise_index,
            topic: command.input.topic,
          });
          if (options.dispatchError !== undefined) {
            throw options.dispatchError();
          }
          const data = options.response?.() ?? {
            ...exerciseFixture('micro-session-v3-gap-filling.response.json'),
            planned_types: ['gap_filling', 'annotation', 'choose_from_list'],
          };
          const dispatchResult = {
            operation: command.operation,
            data,
            downstreamMs: 12,
            usage: {
              inputTokens: 120,
              outputTokens: 240,
              totalTokens: 360,
            },
          };
          command.onAiServiceResultAvailable?.(dispatchResult);
          await command.beforeResultStored?.(dispatchResult);
          return dispatchResult;
        },
        (raw) => raw as never,
      );
      return execution.replay
        ? { ...execution.result, downstreamMs: 0, idempotentReplay: true }
        : execution.result;
    },
  } as GradingOrchestratorPort;

  const gate = createAdmissionGate({
    admission: {
      consume: jest.fn(
        async (
          request: GradedAdmissionRequest,
        ): Promise<GradedAdmissionDecision> => {
          admissionCalls.push(request);
          if (options.rateDecision !== undefined) return options.rateDecision;
          if (quotaExhausted) return { stage: 'quota', quota: 1 };
          return {
            stage: 'admitted',
            rate: { limit: 100, remaining: 99, resetInMs: 60_000 },
          };
        },
      ),
    },
    concurrencyLimiter: {
      acquire: jest.fn(async () => {
        acquiredPermits += 1;
        let released = false;
        return {
          allowed: true as const,
          lease: {
            release: async () => {
              if (!released) {
                released = true;
                releasedPermits += 1;
              }
            },
          },
        };
      }),
    },
    operationSuspension: {
      isSuspended: jest.fn(async () => false),
    },
    recordSuspensionRefusal: jest.fn(),
  });

  const engine = new GradedPipelineEngine(
    orchestrator,
    metering,
    gate,
    idempotency,
    { count: async () => 0 },
  );

  const rateLimiter: RateLimiterPort = {
    consume: jest.fn(async (request) => {
      rateLimitCalls.push(request);
      return {
        allowed: true,
        standing: { limit: 100, remaining: 99, resetInMs: 60_000 },
      };
    }),
  };

  const apiKeyGuard = {
    canActivate(context: ExecutionContext) {
      const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
      request.aihubAuth = key;
      request.aihubApiKeyHash = apiKeyHash;
      openMeteringEvidence(request, {
        operation: SESSION_EXERCISE_CREATE,
        organizationId: key.organizationId,
        apiKeyId: key.apiKeyId,
        environment: key.environment,
      });
      return true;
    },
  };
  const identityGuard = {
    canActivate(context: ExecutionContext) {
      context.switchToHttp().getRequest<AuthenticatedRequest>().aihubIdentity =
        {
          userId: owner.endUserId,
          organizationId: owner.organizationId,
          scopes: [],
          mode: 'declared_id',
        };
      return true;
    },
  };

  const moduleRef = await Test.createTestingModule({
    controllers: [CreateWritingEmbedSessionController],
    providers: [
      { provide: WritingEmbedSessions, useValue: embedSessions },
      { provide: GRADED_PIPELINE_ENGINE, useValue: engine },
      { provide: WRITING_PRACTICE_EXERCISE_SNAPSHOTS, useValue: snapshots },
      { provide: RATE_LIMITER, useValue: rateLimiter },
      { provide: METERING_FINALIZER, useValue: metering },
      { provide: APP_FILTER, useClass: HttpExceptionFilter },
    ],
  })
    .overrideGuard(ApiKeyGuard)
    .useValue(apiKeyGuard)
    .overrideGuard(UserIdentityGuard)
    .useValue(identityGuard)
    .compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      ...createAppFastifyErrorOptions(writeRequestCompletion),
      genReqId: () => generateRequestId(),
    }),
    { bufferLogs: true },
  );
  registerTestHttpApplication(app);
  if (options.onSend !== undefined) {
    const onSend = options.onSend;
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onSend', async (_req, _reply, payload) => {
        onSend(acquiredPermits - releasedPermits);
        return payload;
      });
  }
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return {
    app,
    snapshots,
    insertedSessions,
    dispatchCalls,
    admissionCalls,
    rateLimitCalls,
    usageRepository,
    setQuotaExhausted: (next: boolean) => {
      quotaExhausted = next;
    },
    setIssueError: (fn: (() => Error) | undefined) => {
      issueError = fn;
    },
    permits: () => ({
      acquired: acquiredPermits,
      released: releasedPermits,
      active: acquiredPermits - releasedPermits,
    }),
  };
}

describe('POST /v2/ielts/writing/embed-sessions new-exercise form', () => {
  it('keeps 2.38.0 exercise_id bodies valid and rejects bodies mixing both forms', () => {
    expect(
      Value.Check(CreateWritingEmbedSessionRequestSchema, {
        exercise_id: '11111111-1111-4111-8111-111111111111',
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateWritingEmbedSessionRequestSchema, {
        exercise_id: '11111111-1111-4111-8111-111111111111',
        parent_origin: 'https://parent.example',
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateWritingEmbedSessionRequestSchema, {
        ...validNewExerciseBody,
        parent_origin: 'https://parent.example',
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateWritingEmbedSessionRequestSchema, {
        exercise_id: '11111111-1111-4111-8111-111111111111',
        topic: validNewExerciseBody.topic,
      }),
    ).toBe(false);
    expect(
      Value.Check(CreateWritingEmbedSessionRequestSchema, {
        ...validNewExerciseBody,
        exercise_id: '11111111-1111-4111-8111-111111111111',
      }),
    ).toBe(false);
    expect(Value.Check(CreateWritingEmbedSessionRequestSchema, {})).toBe(false);
  });

  it('creates, retains, opens, counts rate limit once, and replays with a fresh URL after expiry', async () => {
    const harness = await createHarness();
    try {
      const first = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': '  new-ex-key-1  ' },
        payload: validNewExerciseBody,
      });
      expect(first.statusCode).toBe(201);
      const firstData = first.json<{
        data: { iframe_url: string; exercise_id: string; expires_at: string };
      }>().data;
      const firstToken = new URL(firstData.iframe_url).hash.slice(
        '#token='.length,
      );
      expect(firstToken).toHaveLength(43);
      expect(firstData.iframe_url).toContain('mode=session');
      expect(harness.dispatchCalls).toHaveLength(1);
      expect(harness.dispatchCalls[0]?.exercise_index).toBe(1);
      // Rate limit is counted once by the graded pipeline, never also by RateLimiterPort.
      expect(harness.admissionCalls).toHaveLength(1);
      expect(harness.rateLimitCalls).toHaveLength(0);

      // The exercise is retained for the same owner.
      const retained = await harness.snapshots.get(
        owner,
        firstData.exercise_id,
      );
      expect(retained.meta.exercise_id).toBe(firstData.exercise_id);

      // Expire the first token and exhaust quota; replay still succeeds without dispatch.
      harness.insertedSessions[0] = {
        ...harness.insertedSessions[0]!,
        expiresAt: new Date(0),
      };
      harness.setQuotaExhausted(true);

      const replay = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'new-ex-key-1' },
        payload: validNewExerciseBody,
      });
      expect(replay.statusCode).toBe(201);
      const replayData = replay.json<{
        data: { iframe_url: string; exercise_id: string; expires_at: string };
      }>().data;
      const replayToken = new URL(replayData.iframe_url).hash.slice(
        '#token='.length,
      );
      expect(replayData.exercise_id).toBe(firstData.exercise_id);
      expect(replayToken).not.toBe(firstToken);
      expect(harness.dispatchCalls).toHaveLength(1);

      // A later call with the returned exercise_id gives another fresh URL and counts rate limit once.
      const reopened = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        payload: { exercise_id: firstData.exercise_id },
      });
      expect(reopened.statusCode).toBe(201);
      const reopenedData = reopened.json<{
        data: { iframe_url: string; exercise_id: string };
      }>().data;
      expect(reopenedData.exercise_id).toBe(firstData.exercise_id);
      expect(reopenedData.iframe_url).not.toBe(replayData.iframe_url);
      expect(harness.rateLimitCalls).toHaveLength(1);
      expect(harness.admissionCalls).toHaveLength(2);
      expect(harness.dispatchCalls).toHaveLength(1);
    } finally {
      await harness.app.close();
    }
  });

  it.each([
    ['both forms', { ...validNewExerciseBody, exercise_id: 'ex_123' }],
    ['neither form', {}],
    ['only parent_origin', { parent_origin: 'https://parent.example' }],
    ['extra exercise_index', { ...validNewExerciseBody, exercise_index: 1 }],
  ])(
    'rejects %s with 400 INVALID_REQUEST before dispatch',
    async (_label, body) => {
      const harness = await createHarness();
      try {
        const response = await harness.app.inject({
          method: 'POST',
          url: '/v2/ielts/writing/embed-sessions',
          headers: { 'idempotency-key': 'bad-form-key' },
          payload: body,
        });
        expect(response.statusCode).toBe(400);
        expect(response.json<{ error: { code: string } }>().error.code).toBe(
          'INVALID_REQUEST',
        );
        expect(harness.dispatchCalls).toHaveLength(0);
        expect(harness.admissionCalls).toHaveLength(0);
      } finally {
        await harness.app.close();
      }
    },
  );

  it('refuses disabled tier, bad parent_origin, missing Idempotency-Key, and off-host reference.image_url before dispatch', async () => {
    const disabled = await createHarness({ enabled: false });
    try {
      const res = await disabled.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'k1' },
        payload: validNewExerciseBody,
      });
      expect(res.statusCode).toBe(403);
      expect(disabled.dispatchCalls).toHaveLength(0);
      expect(disabled.admissionCalls).toHaveLength(0);
    } finally {
      await disabled.app.close();
    }

    const harness = await createHarness();
    try {
      const badOrigin = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'k2' },
        payload: {
          ...validNewExerciseBody,
          parent_origin: 'https://other.example',
        },
      });
      expect(badOrigin.statusCode).toBe(400);
      expect(
        badOrigin.json<{ error: { details: Record<string, unknown> } }>().error
          .details['parent_origin'],
      ).toBe('must name a registered Writing embed origin');

      const offHostImage = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'k3' },
        payload: {
          topic: 'Charts',
          writing_task: 1,
          criterion: 'task_achievement',
          error_code: 'TA01',
          reference: {
            prompt: 'Describe the chart.',
            question_type: 'line_graph',
            image_url: 'https://evil.example/chart.png',
            comments: [{ quote: 'The line rose.', explanation: 'Good.' }],
          },
        },
      });
      expect(offHostImage.statusCode).toBe(400);
      expect(
        offHostImage.json<{ error: { details: Record<string, unknown> } }>()
          .error.details['reference.image_url'],
      ).toBe('must use the AIHUB chart host');

      const missingKey = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        payload: validNewExerciseBody,
      });
      expect(missingKey.statusCode).toBe(400);
      expect(
        missingKey.json<{ error: { details: Record<string, unknown> } }>().error
          .details['Idempotency-Key'],
      ).toBeDefined();

      expect(harness.dispatchCalls).toHaveLength(0);
      expect(harness.admissionCalls).toHaveLength(0);
    } finally {
      await harness.app.close();
    }
  });

  it.each([
    ['the Task 1 sample URL', TASK1_SAMPLE_IMAGE_URL],
    [
      'a Sandbox chart uploaded through the chart-upload route',
      'https://s3.wispace.app/aihub-sandbox-writing-charts/writing-charts/chart_01J00000000000000000000001/published',
    ],
  ])('accepts %s on s3.wispace.app for Task 1', async (_label, imageUrl) => {
    const harness = await createHarness();
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'task1-chart-ok' },
        payload: {
          topic: 'Charts',
          writing_task: 1,
          criterion: 'task_achievement',
          error_code: 'TA01',
          reference: {
            prompt: 'Describe the chart.',
            question_type: 'line_graph',
            image_url: imageUrl,
            comments: [{ quote: 'The line rose.', explanation: 'Good.' }],
          },
        },
      });
      expect(response.statusCode).toBe(201);
      expect(harness.dispatchCalls).toHaveLength(1);
    } finally {
      await harness.app.close();
    }
  });

  it.each<[string, () => PracticeSessionExerciseResponse]>([
    [
      'short_writing',
      () => ({
        ...exerciseFixture('micro-short_writing.response.json'),
        planned_types: ['gap_filling', 'annotation', 'short_writing'],
      }),
    ],
    [
      'long_writing',
      () => ({
        ...exerciseFixture('longwriting.response.json'),
        planned_types: [],
      }),
    ],
  ])(
    'creates, retains, and opens a %s exercise without redispatching on replay',
    async (type, buildExercise) => {
      const harness = await createHarness({ response: buildExercise });
      try {
        const first = await harness.app.inject({
          method: 'POST',
          url: '/v2/ielts/writing/embed-sessions',
          headers: { 'idempotency-key': `${type}-key` },
          payload: validNewExerciseBody,
        });
        expect(first.statusCode).toBe(201);
        const firstData = first.json<{
          data: { iframe_url: string; exercise_id: string; expires_at: string };
        }>().data;
        expect(firstData.exercise_id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
        expect(firstData.iframe_url).toContain('#token=');
        expect(harness.insertedSessions).toHaveLength(1);
        expect(harness.dispatchCalls).toHaveLength(1);

        const retained = await harness.snapshots.get(
          owner,
          firstData.exercise_id,
        );
        expect(retained.meta.type).toBe(type);

        // Repeating the same key and body reaches the same stored exercise with a fresh URL and no second dispatch.
        const replay = await harness.app.inject({
          method: 'POST',
          url: '/v2/ielts/writing/embed-sessions',
          headers: { 'idempotency-key': `${type}-key` },
          payload: validNewExerciseBody,
        });
        expect(replay.statusCode).toBe(201);
        const replayData = replay.json<{
          data: { iframe_url: string; exercise_id: string };
        }>().data;
        expect(replayData.exercise_id).toBe(firstData.exercise_id);
        expect(replayData.iframe_url).not.toBe(firstData.iframe_url);
        expect(harness.dispatchCalls).toHaveLength(1);
        expect(harness.insertedSessions).toHaveLength(2);
      } finally {
        await harness.app.close();
      }
    },
  );

  it('meters new-exercise creation and replay with 201 and tokens, sets Idempotent-Replay, releases permits before finish on success/replay/failure, and leaves exercise_id unmetered', async () => {
    const activeBeforeFinish: number[] = [];
    const harness = await createHarness({
      onSend: (active) => activeBeforeFinish.push(active),
    });
    try {
      const first = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'meter-and-permit-key' },
        payload: validNewExerciseBody,
      });
      expect(first.statusCode).toBe(201);
      expect(first.headers['idempotent-replay']).toBeUndefined();
      const exerciseId = first.json<{ data: { exercise_id: string } }>().data
        .exercise_id;
      expect(harness.permits()).toEqual({
        acquired: 1,
        released: 1,
        active: 0,
      });
      expect(harness.usageRepository.records).toHaveLength(1);
      expect(harness.usageRepository.records[0]).toMatchObject({
        organizationId: owner.organizationId,
        operation: SESSION_EXERCISE_CREATE,
        outcome: 'success',
        httpStatus: 201,
        billableRequests: 1,
        usage: {
          inputTokens: 120,
          outputTokens: 240,
          totalTokens: 360,
        },
      });

      const replay = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'meter-and-permit-key' },
        payload: validNewExerciseBody,
      });
      expect(replay.statusCode).toBe(201);
      expect(replay.headers['idempotent-replay']).toBe('true');
      expect(harness.usageRepository.records).toHaveLength(2);
      expect(harness.usageRepository.records[1]).toMatchObject({
        organizationId: owner.organizationId,
        operation: SESSION_EXERCISE_CREATE,
        outcome: 'success',
        httpStatus: 201,
        billableRequests: 0,
      });
      expect(harness.permits()).toEqual({
        acquired: 2,
        released: 2,
        active: 0,
      });

      // The exercise_id form stays unmetered and acquires no permit.
      const reopen = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        payload: { exercise_id: exerciseId },
      });
      expect(reopen.statusCode).toBe(201);
      expect(harness.usageRepository.records).toHaveLength(2);
      expect(harness.permits()).toEqual({
        acquired: 2,
        released: 2,
        active: 0,
      });

      // Failure in issueForExercise after gradedRequest.execute() still releases the permit.
      harness.setIssueError(() => new Error('session insert failed'));
      const failedAfterExecute = await harness.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'issue-fails-after-execute' },
        payload: validNewExerciseBody,
      });
      expect(failedAfterExecute.statusCode).toBe(500);
      expect(harness.permits()).toEqual({
        acquired: 3,
        released: 3,
        active: 0,
      });
      // Every response (201 success, 201 replay, 201 reopen, 500 failure after execute)
      // released its permit before reply.raw emitted 'finish'.
      expect(activeBeforeFinish).toEqual([0, 0, 0, 0]);
    } finally {
      await harness.app.close();
    }
  });

  it('preserves provider errors, timeouts and Retry-After without creating a session', async () => {
    const providerRefused = await createHarness({
      dispatchError: () =>
        new AppError({
          code: 'INVALID_REQUEST',
          message: 'Unsupported error code',
          retryable: false,
        }),
    });
    try {
      const response = await providerRefused.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'provider-refused-key' },
        payload: validNewExerciseBody,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: { code: string } }>().error.code).toBe(
        'INVALID_REQUEST',
      );
      expect(providerRefused.insertedSessions).toHaveLength(0);
    } finally {
      await providerRefused.app.close();
    }

    const timedOut = await createHarness({
      dispatchError: () => timeoutError(),
    });
    try {
      const response = await timedOut.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'timeout-key' },
        payload: validNewExerciseBody,
      });
      expect(response.statusCode).toBe(504);
      expect(response.json<{ error: { code: string } }>().error.code).toBe(
        'AI_SERVICE_TIMEOUT',
      );
      expect(timedOut.insertedSessions).toHaveLength(0);
    } finally {
      await timedOut.app.close();
    }

    const limited = await createHarness({
      rateDecision: { stage: 'rate_limit', retryAfterMs: 12_500 },
    });
    try {
      const response = await limited.app.inject({
        method: 'POST',
        url: '/v2/ielts/writing/embed-sessions',
        headers: { 'idempotency-key': 'limited-key' },
        payload: validNewExerciseBody,
      });
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe('13');
      expect(response.json<{ error: { code: string } }>().error.code).toBe(
        'RATE_LIMITED',
      );
      expect(limited.dispatchCalls).toHaveLength(0);
      expect(limited.insertedSessions).toHaveLength(0);
    } finally {
      await limited.app.close();
    }
  });
});
