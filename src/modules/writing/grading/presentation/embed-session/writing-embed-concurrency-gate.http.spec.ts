import http from 'node:http';
import { APP_FILTER, Reflector } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppError } from '@/common/errors/app-error';
import { createAppFastifyErrorOptions } from '@/common/http/transport/framework-error-responses';
import { generateRequestId } from '@/common/request-context/request-id';
import { hashOpaqueToken } from '@/common/security/opaque-token-issuer';
import type { StoredExerciseGradeDispatchInput } from '@/contracts/writing/v2/practice-grades';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineContext,
  type GradedResultHooks,
} from '@/modules/gateway/public/graded-pipeline';
import {
  API_KEY_AUTHENTICATOR,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { writeRequestCompletion } from '@/modules/metering/public/http-hooks';
import { METERING_FINALIZER } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { END_USER_ERASURE_FENCE } from '@/modules/privacy/public/end-user-erasure-fence';
import { WritingEmbedChartImage } from '@/modules/writing/grading/application/embed-session/writing-embed-chart-image';
import { WritingEmbedSessionGrades } from '@/modules/writing/grading/application/embed-session/writing-embed-session-grades';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import { WRITING_EMBED_BUNDLE_STORAGE } from '@/modules/writing/grading/application/writing-embed-bundle.port';
import { WRITING_EMBED_CONFIG_REPOSITORY } from '@/modules/writing/grading/application/writing-embed-config.port';
import type { WritingEmbedConfig } from '@/modules/writing/grading/domain/writing-embed-config';
import { WritingEmbedSessionGradeController } from '@/modules/writing/grading/presentation/embed-session/writing-embed-session-grade.controller';
import { WritingEmbedSessionImageController } from '@/modules/writing/grading/presentation/embed-session/writing-embed-session-image.controller';
import { WritingEmbedController } from '@/modules/writing/grading/presentation/origins/writing-embed.controller';
import { WritingEmbedSessionController } from '@/modules/writing/grading/presentation/writing-embed-session.controller';
import { WritingEmbedSessionGuard } from '@/modules/writing/grading/presentation/writing-embed-session.guard';
import { InMemoryWritingEmbedBundleStorage } from '@/modules/writing/grading/testing/in-memory-writing-embed-bundle.storage';
import { registerTestHttpApplication } from '../../../../../../test/support/http/register-test-http-application';
import { useTestRuntimeConfiguration } from '../../../../../../test/support/runtime/test-runtime-configuration';
import {
  WRITING_EMBED_CONCURRENCY_GATE,
  WRITING_EMBED_GATE_DEFAULTS,
  WritingEmbedConcurrencyGate,
  type WritingEmbedConcurrencyGateOptions,
} from './writing-embed-concurrency-gate';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(
  predicate: () => boolean,
  details: () => string = () => '',
): Promise<void> {
  let turns = 0;
  while (!predicate()) {
    if (turns++ >= 500) {
      throw new Error(`HTTP condition did not settle: ${details()}`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const TOKEN = 'a'.repeat(43);
const EXERCISE_ID = '11111111-1111-4111-8111-111111111111';
const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const GRADE_DISPATCH_INPUT: StoredExerciseGradeDispatchInput = {
  exercise_id: EXERCISE_ID,
  question_no: 1,
  user_answer: 'My essay.',
  grade_request: {
    exercise_type: 'short_writing',
    instruction: 'Write a short answer.',
    question_no: 1,
    question_text: 'Explain the topic.',
    question_image: null,
    hint: [],
    sample_answer: 'A sample answer.',
    ai_grading_rubric: 'Assess relevance.',
    user_answer: 'My essay.',
  },
  answer_sha256: 'a'.repeat(64),
};

const session: WritingEmbedSession = {
  environment: 'sandbox',
  organizationId: 'org_embed_gate',
  endUserId: 'learner_embed_gate',
  tokenHash: hashOpaqueToken(TOKEN),
  apiKeyHash: 'cd'.repeat(32),
  exerciseId: EXERCISE_ID,
  embedId: 'embed_gate',
  parentOrigin: 'https://parent.example',
  expiresAt: new Date(Date.now() + 60_000),
};

const embed: WritingEmbedConfig = {
  embedId: session.embedId,
  organizationId: session.organizationId,
  environment: 'sandbox',
  origins: [session.parentOrigin],
};

const apiKey: AuthenticatedApiKey = {
  organizationId: session.organizationId,
  apiKeyId: 'key_embed_gate',
  environment: 'sandbox',
  scopes: ['writing.exercise'],
  rateLimitRpm: 1_000,
  sandboxRateLimitRpm: 1_000,
  maxConcurrent: 10,
  monthlyRequestQuota: null,
  hardStopOnQuota: false,
  allowedEnvironments: ['sandbox'],
};

interface HarnessOverrides {
  readonly gateOptions?: WritingEmbedConcurrencyGateOptions;
  readonly findByEmbedId?: (embedId: string) => Promise<WritingEmbedConfig>;
  readonly findSession?: (
    rawToken: string,
  ) => Promise<WritingEmbedSession | undefined>;
  readonly learnerView?: () => Promise<unknown>;
  readonly submitAttempt?: () => Promise<unknown>;
  readonly getQuestionImage?: () => Promise<{
    contentType: 'image/png';
    bytes: Uint8Array;
  }>;
  readonly prepareGrade?: () => Promise<void>;
  readonly executeGrade?: () => Promise<unknown>;
}

async function createHarness(overrides: HarnessOverrides = {}) {
  const gate = new WritingEmbedConcurrencyGate(overrides.gateOptions);
  const bundle = new InMemoryWritingEmbedBundleStorage();
  bundle.put('index.html', '<html><body>entry</body></html>', 'text/html');
  bundle.put('1.3.0/app.js', 'console.log(1);', 'text/javascript');

  const config = useTestRuntimeConfiguration({
    NODE_ENV: 'test',
    AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox',
    AIHUB_SANDBOX_HOST: 'sandbox.test',
    AIHUB_WRITING_EMBED_SESSIONS_ENABLED: 'true',
  });

  const sessions = {
    isEnabled: () => true,
    requireEnabled: () => undefined,
    find: jest.fn(async (rawToken: string) =>
      overrides.findSession
        ? overrides.findSession(rawToken)
        : rawToken === TOKEN
          ? session
          : undefined,
    ),
    unauthorizedSession: () =>
      new AppError({
        code: 'UNAUTHORIZED',
        message: 'Writing embed session is unavailable',
        retryable: false,
      }),
    learnerView: jest.fn(async () =>
      overrides.learnerView
        ? overrides.learnerView()
        : {
            exercise: {
              meta: { type: 'gap_filling', exercise_id: EXERCISE_ID },
              exercise: [],
            },
            attempts: [],
          },
    ),
    submitAttempt: jest.fn(async () =>
      overrides.submitAttempt
        ? overrides.submitAttempt()
        : {
            attempt_id: 'attempt_1',
            exercise_id: EXERCISE_ID,
            status: 'completed',
            score: { correct_count: 1, total: 1 },
            server_receipt_time: new Date().toISOString(),
          },
    ),
  };

  const embedConfigs = {
    findByEmbedId: jest.fn(async (embedId: string) =>
      overrides.findByEmbedId ? overrides.findByEmbedId(embedId) : embed,
    ),
  };

  const images = {
    getQuestionImage: jest.fn(async () =>
      overrides.getQuestionImage
        ? overrides.getQuestionImage()
        : { contentType: 'image/png' as const, bytes: PNG_BYTES },
    ),
    notFound: () =>
      new AppError({
        code: 'NOT_FOUND',
        message: 'Writing embed question image was not found',
        retryable: false,
      }),
  };

  const sessionGrades = {
    execute: jest.fn(
      async (
        _input: unknown,
        dispatch: (
          scopedKey: string,
          dispatchInput: StoredExerciseGradeDispatchInput,
          resultHooks: GradedResultHooks,
        ) => Promise<unknown>,
      ) => {
        await overrides.prepareGrade?.();
        return await dispatch('grade-key', GRADE_DISPATCH_INPUT, {
          beforeDispatch: async () => async () => undefined,
        });
      },
    ),
  };

  const gradedRequest = {
    execute: jest.fn(
      async (
        context: GradedPipelineContext<'writing.practiceExercises.grades.create'>,
      ) => {
        const hooks = context.resultHooksFor?.(GRADE_DISPATCH_INPUT);
        const release = await hooks?.beforeDispatch?.();
        try {
          return overrides.executeGrade
            ? await overrides.executeGrade()
            : {
                data: {
                  grade_id: 'grade_1',
                  exercise_id: EXERCISE_ID,
                  question_no: 1,
                  score: 7,
                  feedback: 'Good.',
                  created_at: new Date().toISOString(),
                },
              };
        } finally {
          await release?.();
        }
      },
    ),
  };

  const metering = {
    record: jest.fn(async () => undefined),
    finalize: jest.fn(async () => 'landed' as const),
    recordUndeliveredResponse: jest.fn(async () => undefined),
  };

  const moduleRef = await Test.createTestingModule({
    controllers: [
      WritingEmbedController,
      WritingEmbedSessionController,
      WritingEmbedSessionImageController,
      WritingEmbedSessionGradeController,
    ],
    providers: [
      Reflector,
      RateLimitGuard,
      WritingEmbedSessionGuard,
      { provide: APP_FILTER, useClass: HttpExceptionFilter },
      { provide: REQUEST_ENVIRONMENT_CONFIG, useValue: config },
      { provide: WRITING_EMBED_BUNDLE_STORAGE, useValue: bundle },
      { provide: WRITING_EMBED_CONFIG_REPOSITORY, useValue: embedConfigs },
      { provide: WRITING_EMBED_CONCURRENCY_GATE, useValue: gate },
      { provide: WritingEmbedSessions, useValue: sessions },
      { provide: WritingEmbedChartImage, useValue: images },
      { provide: WritingEmbedSessionGrades, useValue: sessionGrades },
      {
        provide: API_KEY_AUTHENTICATOR,
        useValue: { authenticateByHash: jest.fn(async () => apiKey) },
      },
      {
        provide: END_USER_ERASURE_FENCE,
        useValue: { isFenced: jest.fn(async () => false) },
      },
      {
        provide: RATE_LIMITER,
        useValue: { consume: jest.fn(async () => ({ allowed: true })) },
      },
      { provide: GRADED_PIPELINE_ENGINE, useValue: gradedRequest },
      { provide: METERING_FINALIZER, useValue: metering },
    ],
  }).compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      ...createAppFastifyErrorOptions(writeRequestCompletion),
      genReqId: () => generateRequestId(),
    }),
  );
  registerTestHttpApplication(app, { embedGate: gate });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  return {
    app,
    gate,
    sessions,
    embedConfigs,
    images,
    sessionGrades,
    gradedRequest,
    bundle,
  };
}

async function holdEntryAndQueue(
  harness: Awaited<ReturnType<typeof createHarness>>,
  entryUrl: string,
): Promise<{
  readonly held: ReturnType<typeof harness.app.inject>;
  readonly waiting: ReturnType<typeof harness.app.inject>;
}> {
  const held = harness.app.inject({
    method: 'GET',
    url: entryUrl,
    headers: { host: 'sandbox.test' },
  });
  await waitUntil(
    () => harness.embedConfigs.findByEmbedId.mock.calls.length >= 1,
  );
  const waiting = harness.app.inject({
    method: 'GET',
    url: entryUrl,
    headers: { host: 'sandbox.test' },
  });
  await waitUntil(() => harness.gate.queued >= 1);
  return { held, waiting };
}

function sendRawRequest(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string> },
): {
  readonly req: http.ClientRequest;
  readonly done: Promise<{ status: number; body: string }>;
} {
  let req!: http.ClientRequest;
  const done = new Promise<{ status: number; body: string }>(
    (resolve, reject) => {
      req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          method: options.method,
          path: options.path,
          headers: options.headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    },
  );
  return { req, done };
}

describe('Writing embed concurrency gate (HTTP)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('caps concurrent gated /embed/ requests under a 300-request burst, lets bundle files bypass, and completes all with 200', async () => {
    let activeWork = 0;
    let maxActiveWork = 0;
    const pending: Deferred<void>[] = [];
    let progress = 0;
    let completedResponses = 0;
    const progressWaiters = new Set<() => void>();
    const notifyProgress = (): void => {
      progress += 1;
      for (const resolve of progressWaiters) resolve();
      progressWaiters.clear();
    };
    const track = async <T>(value: T): Promise<T> => {
      activeWork += 1;
      maxActiveWork = Math.max(maxActiveWork, activeWork);
      const gate = deferred<void>();
      pending.push(gate);
      notifyProgress();
      try {
        await gate.promise;
        return value;
      } finally {
        activeWork -= 1;
      }
    };

    const harness = await createHarness({
      gateOptions: WRITING_EMBED_GATE_DEFAULTS,
      findByEmbedId: async () => track(embed),
      learnerView: async () =>
        track({
          exercise: {
            meta: { type: 'gap_filling', exercise_id: EXERCISE_ID },
            exercise: [],
          },
          attempts: [],
        }),
      submitAttempt: async () =>
        track({
          attempt_id: 'attempt_1',
          exercise_id: EXERCISE_ID,
          status: 'completed',
          score: { correct_count: 1, total: 1 },
          server_receipt_time: new Date().toISOString(),
        }),
      getQuestionImage: async () =>
        track({ contentType: 'image/png' as const, bytes: PNG_BYTES }),
    });

    try {
      const requests: ReturnType<typeof harness.app.inject>[] = [];
      const requestCount = 300;
      for (let i = 0; i < requestCount; i += 1) {
        const kind = i % 4;
        if (kind === 0) {
          requests.push(
            harness.app.inject({
              method: 'GET',
              url: `/embed/writing-micro/v1/?e=${embed.embedId}&parent=${encodeURIComponent(embed.origins[0]!)}&mode=session`,
              headers: { host: 'sandbox.test' },
            }),
          );
        } else if (kind === 1) {
          requests.push(
            harness.app.inject({
              method: 'GET',
              url: '/embed/writing-micro/v1/session/exercise',
              headers: { authorization: `Bearer ${TOKEN}` },
            }),
          );
        } else if (kind === 2) {
          requests.push(
            harness.app.inject({
              method: 'POST',
              url: '/embed/writing-micro/v1/session/attempts',
              headers: {
                authorization: `Bearer ${TOKEN}`,
                'idempotency-key': `key-${i}`,
              },
              payload: { answers: { '1': 'answer' } },
            }),
          );
        } else {
          requests.push(
            harness.app.inject({
              method: 'GET',
              url: '/embed/writing-micro/v1/session/questions/1/image',
              headers: { authorization: `Bearer ${TOKEN}` },
            }),
          );
        }
      }

      // Wait until the first wave saturates the 8 places.
      await waitUntil(() => pending.length >= 8);
      expect(harness.gate.active).toBe(8);
      expect(harness.gate.queued).toBe(requestCount - 8);
      expect(maxActiveWork).toBe(8);

      // Bundle asset files bypass the gate even while all 8 places are held.
      const asset = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/1.3.0/app.js',
        headers: { host: 'sandbox.test' },
      });
      expect(asset.statusCode).toBe(200);
      expect(asset.body).toBe('console.log(1);');
      expect(harness.gate.active).toBe(8);

      // Release waves deterministically until every request has completed.
      const results = Promise.all(requests);
      for (const request of requests) {
        void request.then(
          () => {
            completedResponses += 1;
            notifyProgress();
            return undefined;
          },
          () => {
            completedResponses += 1;
            notifyProgress();
            return undefined;
          },
        );
      }
      let released = 0;
      while (completedResponses < requestCount) {
        const currentProgress = progress;
        for (const item of pending.slice(released)) item.resolve();
        released = pending.length;
        if (completedResponses === requestCount) break;
        await new Promise<void>((resolve) => {
          if (progress !== currentProgress) resolve();
          else progressWaiters.add(resolve);
        });
      }

      const responses = await results;
      expect(responses.every((res) => res.statusCode === 200)).toBe(true);
      expect(maxActiveWork).toBe(WRITING_EMBED_GATE_DEFAULTS.maxConcurrent);
      expect(harness.gate.active).toBe(0);
      expect(harness.gate.queued).toBe(0);
    } finally {
      for (const item of pending) item.resolve();
      await harness.app.close();
    }
  });

  it('serves a 40-learner class of 480 gated requests at 100 ms each within the edge cap', async () => {
    let activeWork = 0;
    let maxActiveWork = 0;
    let virtualNow = 0;
    let progress = 0;
    let entryLookups = 0;
    const workDurations: number[] = [];
    const pendingWork: Array<{
      startedAt: number;
      duration: number;
      done: boolean;
      resolve: () => void;
    }> = [];
    const progressWaiters = new Set<() => void>();
    const notifyProgress = (): void => {
      progress += 1;
      for (const resolve of progressWaiters) resolve();
      progressWaiters.clear();
    };
    const work = async <T>(value: T, duration: number): Promise<T> => {
      activeWork += 1;
      maxActiveWork = Math.max(maxActiveWork, activeWork);
      const startedAt = virtualNow;
      const finished = deferred<void>();
      const scheduled = {
        startedAt,
        duration,
        done: false,
        resolve: () => finished.resolve(),
      };
      pendingWork.push(scheduled);
      notifyProgress();
      try {
        await finished.promise;
        workDurations.push(virtualNow - startedAt);
        return value;
      } finally {
        activeWork -= 1;
      }
    };
    const harness = await createHarness({
      gateOptions: WRITING_EMBED_GATE_DEFAULTS,
      findByEmbedId: async () => {
        entryLookups += 1;
        return await work(embed, entryLookups <= 40 ? 100 : 10);
      },
      learnerView: async () =>
        await work(
          {
            exercise: {
              meta: { type: 'gap_filling', exercise_id: EXERCISE_ID },
              exercise: [],
            },
            attempts: [],
          },
          90,
        ),
      getQuestionImage: async () =>
        await work({ contentType: 'image/png' as const, bytes: PNG_BYTES }, 90),
    });
    const runPhase = async (
      requests: ReturnType<typeof harness.app.inject>[],
      count: number,
      phaseStart: number,
    ): Promise<void> => {
      await waitUntil(
        () =>
          harness.gate.active === Math.min(8, count) &&
          harness.gate.queued === Math.max(0, count - 8) &&
          pendingWork.length >= phaseStart + Math.min(8, count),
      );
      expect(harness.gate.active + harness.gate.queued).toBe(count);
      expect(harness.gate.active + harness.gate.queued).toBeLessThanOrEqual(
        400,
      );
      let completed = 0;
      const results = Promise.all(requests);
      for (const request of requests) {
        void request.then(
          () => {
            completed += 1;
            notifyProgress();
            return undefined;
          },
          () => {
            completed += 1;
            notifyProgress();
            return undefined;
          },
        );
      }
      while (completed < count) {
        const next = pendingWork.filter((scheduled) => !scheduled.done);
        if (next.length === 0) {
          const currentProgress = progress;
          await new Promise<void>((resolve) => {
            if (progress !== currentProgress) resolve();
            else progressWaiters.add(resolve);
          });
          continue;
        }
        const nextDue = Math.min(
          ...next.map((scheduled) => scheduled.startedAt + scheduled.duration),
        );
        virtualNow = Math.max(virtualNow, nextDue);
        for (const scheduled of next) {
          if (scheduled.startedAt + scheduled.duration <= virtualNow) {
            scheduled.done = true;
            scheduled.resolve();
          }
        }
      }
      const responses = await results;
      expect(responses.every((response) => response.statusCode === 200)).toBe(
        true,
      );
      expect(harness.gate.active).toBe(0);
      expect(harness.gate.queued).toBe(0);
    };

    try {
      const entryUrl = `/embed/writing-micro/v1/?e=${embed.embedId}&parent=${encodeURIComponent(embed.origins[0]!)}&mode=session`;
      const entriesStart = pendingWork.length;
      const entries = Array.from({ length: 40 }, () =>
        harness.app.inject({
          method: 'GET',
          url: entryUrl,
          headers: { host: 'sandbox.test' },
        }),
      );
      await runPhase(entries, 40, entriesStart);

      const exercisesStart = pendingWork.length;
      const exercises = Array.from({ length: 40 }, () =>
        harness.app.inject({
          method: 'GET',
          url: '/embed/writing-micro/v1/session/exercise',
          headers: { authorization: `Bearer ${TOKEN}` },
        }),
      );
      await runPhase(exercises, 40, exercisesStart);

      const imagesStart = pendingWork.length;
      const images = Array.from({ length: 400 }, (_, index) =>
        harness.app.inject({
          method: 'GET',
          url: `/embed/writing-micro/v1/session/questions/${(index % 10) + 1}/image`,
          headers: { authorization: `Bearer ${TOKEN}` },
        }),
      );
      await runPhase(images, 400, imagesStart);

      expect(harness.gate.active + harness.gate.queued).toBe(0);
      expect(maxActiveWork).toBe(8);
      expect(activeWork).toBe(0);
      expect(workDurations.filter((duration) => duration === 100)).toHaveLength(
        40,
      );
      expect(workDurations.filter((duration) => duration === 10)).toHaveLength(
        440,
      );
      expect(workDurations.filter((duration) => duration === 90)).toHaveLength(
        440,
      );
      expect(virtualNow).toBe(6_000);
    } finally {
      for (const scheduled of pendingWork) {
        if (!scheduled.done) scheduled.resolve();
      }
      await harness.app.close();
    }
  });
  it('releases after a response is produced while a client is still reading it', async () => {
    const largeImage = Buffer.alloc(8 * 1024 * 1024, 1);
    const harness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 0, maxWaitMs: 5_000 },
      getQuestionImage: async () => ({
        contentType: 'image/png',
        bytes: largeImage,
      }),
    });

    try {
      await harness.app.listen(0, '127.0.0.1');
      const address = harness.app.getHttpServer().address();
      if (address === null || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }
      let response!: http.IncomingMessage;
      const headers = new Promise<number>((resolve, reject) => {
        const request = http.get(
          {
            hostname: '127.0.0.1',
            port: address.port,
            path: '/embed/writing-micro/v1/session/questions/1/image',
            headers: { authorization: `Bearer ${TOKEN}` },
          },
          (received) => {
            response = received;
            received.pause();
            resolve(received.statusCode ?? 0);
          },
        );
        request.on('error', reject);
      });

      expect(await headers).toBe(200);
      expect(harness.gate.active).toBe(0);
      const followUp = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(followUp.statusCode).toBe(200);
      response.destroy();
      expect(harness.gate.active).toBe(0);
    } finally {
      await harness.app.close();
    }
  });

  it('returns retryable 503 SERVICE_OVERLOADED with Retry-After on queue full and wait expiry', async () => {
    const first = deferred<WritingEmbedConfig>();
    const harness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 1, maxWaitMs: 5_000 },
      findByEmbedId: async () => first.promise,
    });
    const entryUrl = `/embed/writing-micro/v1?e=${embed.embedId}&parent=${encodeURIComponent(embed.origins[0]!)}`;
    const logger = harness.app.getHttpAdapter().getInstance().log;
    const loggedErrors = jest.spyOn(logger, 'error');

    try {
      const { held: r1, waiting: r2 } = await holdEntryAndQueue(
        harness,
        entryUrl,
      );

      // Queue is full -> immediate 503 SERVICE_OVERLOADED with Retry-After.
      const overflow = await harness.app.inject({
        method: 'GET',
        url: entryUrl,
        headers: { host: 'sandbox.test' },
      });
      expect(overflow.statusCode).toBe(503);
      expect(Number(overflow.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(overflow.headers['x-request-id']).toBeTruthy();
      expect(overflow.headers['x-content-type-options']).toBe('nosniff');
      expect(overflow.headers['referrer-policy']).toBe('no-referrer');
      expect(overflow.headers['content-security-policy']).toBe(
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      expect(overflow.headers['x-frame-options']).toBeUndefined();
      const overflowBody = overflow.json<{
        error: { code: string; retryable: boolean; retry_after_ms: number };
      }>();
      expect(overflowBody.error.code).toBe('SERVICE_OVERLOADED');
      expect(overflowBody.error.retryable).toBe(true);
      expect(typeof overflowBody.error.retry_after_ms).toBe('number');
      expect(overflowBody.error.retry_after_ms).toBeGreaterThan(0);
      expect(loggedErrors).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'request_completed',
          request_id: overflow.headers['x-request-id'],
          http_status: 503,
          error_code: 'SERVICE_OVERLOADED',
        }),
      );

      first.resolve(embed);
      const [res1, res2] = await Promise.all([r1, r2]);
      expect(res1.statusCode).toBe(200);
      expect(res2.statusCode).toBe(200);
      expect(harness.gate.active).toBe(0);
      expect(harness.gate.queued).toBe(0);
    } finally {
      loggedErrors.mockRestore();
      await harness.app.close();
    }

    // Expired wait returns retryable 503 SERVICE_OVERLOADED with Retry-After.
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const slow = deferred<WritingEmbedConfig>();
    const expiryHarness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 1, maxWaitMs: 500 },
      findByEmbedId: async () => slow.promise,
    });
    try {
      const held = expiryHarness.app.inject({
        method: 'GET',
        url: entryUrl,
        headers: { host: 'sandbox.test' },
      });
      await waitUntil(
        () => expiryHarness.embedConfigs.findByEmbedId.mock.calls.length >= 1,
      );
      const expiring = expiryHarness.app.inject({
        method: 'GET',
        url: entryUrl,
        headers: { host: 'sandbox.test' },
      });
      await waitUntil(() => expiryHarness.gate.queued >= 1);
      await jest.advanceTimersByTimeAsync(500);
      const expired = await expiring;
      expect(expired.statusCode).toBe(503);
      expect(Number(expired.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(expired.json()).toMatchObject({
        error: { code: 'SERVICE_OVERLOADED', retryable: true },
      });
      slow.resolve(embed);
      expect((await held).statusCode).toBe(200);
      expect(expiryHarness.gate.active).toBe(0);
      expect(expiryHarness.gate.queued).toBe(0);
    } finally {
      await expiryHarness.app.close();
    }
  });

  it('releases its place after guard refusal, handler error, and traversal entry paths', async () => {
    let failHandler = false;
    const harness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 0, maxWaitMs: 5_000 },
      learnerView: async () => {
        if (failHandler) {
          throw new Error('unexpected handler fault');
        }
        return {
          exercise: {
            meta: { type: 'gap_filling', exercise_id: EXERCISE_ID },
            exercise: [],
          },
          attempts: [],
        };
      },
    });

    try {
      // Guard refusal (401) gives the single place back.
      const refused = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${'z'.repeat(43)}` },
      });
      expect(refused.statusCode).toBe(401);
      expect(harness.gate.active).toBe(0);

      const gradeRefused = await harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${'z'.repeat(43)}`,
          'idempotency-key': 'grade-refused',
        },
        payload: { question_no: 1, user_answer: 'My essay.' },
      });
      expect(gradeRefused.statusCode).toBe(401);
      expect(harness.gate.active).toBe(0);

      // Handler error (500) gives the single place back.
      failHandler = true;
      const errored = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(errored.statusCode).toBe(500);
      expect(harness.gate.active).toBe(0);

      // Next request succeeds using that same single place.
      failHandler = false;
      const ok = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/exercise',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(ok.statusCode).toBe(200);
      expect(harness.gate.active).toBe(0);

      // Traversal path that falls through to serveEntry is gated too.
      const traversal = await harness.app.inject({
        method: 'GET',
        url: `/embed/writing-micro/v1/%2e%2e/x?e=${embed.embedId}&parent=${encodeURIComponent(embed.origins[0]!)}`,
        headers: { host: 'sandbox.test' },
      });
      expect(traversal.statusCode).toBe(404);
      expect(harness.gate.active).toBe(0);
    } finally {
      await harness.app.close();
    }
  });

  it('frees slots when clients disconnect while waiting or while running', async () => {
    const first = deferred<WritingEmbedConfig>();
    const entered = deferred<void>();
    let calls = 0;
    const harness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 2, maxWaitMs: 5_000 },
      findByEmbedId: async () => {
        calls += 1;
        if (calls === 1) {
          entered.resolve();
          return first.promise;
        }
        return embed;
      },
    });
    const entryPath = `/embed/writing-micro/v1?e=${embed.embedId}&parent=${encodeURIComponent(embed.origins[0]!)}`;

    try {
      await harness.app.listen(0, '127.0.0.1');
      const address = harness.app.getHttpServer().address();
      if (address === null || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }
      const port = address.port;

      const running = sendRawRequest(port, {
        method: 'GET',
        path: entryPath,
        headers: { host: 'sandbox.test' },
      });
      running.done.catch(() => undefined);
      await entered.promise;
      expect(harness.gate.active).toBe(1);

      const waiting = sendRawRequest(port, {
        method: 'GET',
        path: entryPath,
        headers: { host: 'sandbox.test' },
      });
      waiting.done.catch(() => undefined);
      const waitForQueue = async (): Promise<void> => {
        await new Promise<void>((resolve) => {
          const check = (): void => {
            if (harness.gate.queued === 1) resolve();
            else setImmediate(check);
          };
          check();
        });
      };
      await waitForQueue();

      // Disconnect while waiting -> leaves the queue immediately.
      waiting.req.destroy();
      await new Promise<void>((resolve) => {
        const check = (): void => {
          if (harness.gate.queued === 0) resolve();
          else setImmediate(check);
        };
        check();
      });
      expect(harness.gate.queued).toBe(0);
      expect(harness.gate.active).toBe(1);

      // Disconnect while running -> frees the held slot immediately.
      running.req.destroy();
      await new Promise<void>((resolve) => {
        const check = (): void => {
          if (harness.gate.active === 0) resolve();
          else setImmediate(check);
        };
        check();
      });
      expect(harness.gate.active).toBe(0);

      // Next request succeeds using the reclaimed slot.
      const followUp = await sendRawRequest(port, {
        method: 'GET',
        path: entryPath,
        headers: { host: 'sandbox.test' },
      }).done;
      expect(followUp.status).toBe(200);
      expect(harness.gate.active).toBe(0);
      first.resolve(embed);
    } finally {
      await harness.app.close();
    }
  });

  it('holds the short grade reads and releases before the AI Service', async () => {
    const aiDispatch = deferred<{
      data: {
        grade_id: string;
        exercise_id: string;
        question_no: number;
        score: number;
        feedback: string;
        created_at: string;
      };
    }>();
    let activeDuringAi: number | undefined;
    let activeDuringGuard: number | undefined;
    let activeDuringGradePreparation: number | undefined;
    const aiStarted = deferred<void>();

    const harness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 0, maxWaitMs: 5_000 },
      findSession: async (rawToken) => {
        activeDuringGuard = harness.gate.active;
        if (rawToken !== TOKEN) return undefined;
        return session;
      },
      prepareGrade: async () => {
        activeDuringGradePreparation = harness.gate.active;
      },
      executeGrade: async () => {
        activeDuringAi = harness.gate.active;
        aiStarted.resolve();
        return aiDispatch.promise;
      },
    });

    try {
      const gradeRequest = harness.app.inject({
        method: 'POST',
        url: '/embed/writing-micro/v1/session/grades',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'idempotency-key': 'grade-1',
        },
        payload: { question_no: 1, user_answer: 'My essay.' },
      });
      await waitUntil(() => harness.sessions.find.mock.calls.length >= 1);
      await aiStarted.promise;
      expect(activeDuringGuard).toBe(1);
      expect(activeDuringGradePreparation).toBe(1);
      // The gate covers the pre-dispatch reads and is released before the AI call.
      expect(activeDuringAi).toBe(0);
      expect(harness.gate.active).toBe(0);

      aiDispatch.resolve({
        data: {
          grade_id: 'grade_1',
          exercise_id: EXERCISE_ID,
          question_no: 1,
          score: 7,
          feedback: 'Good.',
          created_at: new Date().toISOString(),
        },
      });
      const gradeResponse = await gradeRequest;
      expect(gradeResponse.statusCode).toBe(200);
      expect(harness.gate.active).toBe(0);
    } finally {
      await harness.app.close();
    }
  });

  it('releases its place when a running request hits its route lifecycle timeout', async () => {
    const deadline = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    const hung = deferred<{ contentType: 'image/png'; bytes: Uint8Array }>();
    let calls = 0;
    const harness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 0, maxWaitMs: 5_000 },
      getQuestionImage: async () => {
        calls += 1;
        if (calls === 1) return hung.promise;
        return { contentType: 'image/png', bytes: PNG_BYTES };
      },
    });

    try {
      const first = harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/1/image',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      await waitUntil(
        () => harness.images.getQuestionImage.mock.calls.length >= 1,
      );
      expect(harness.gate.active).toBe(1);

      // Drive the AbortSignal used by the route lifecycle without a wall-clock wait.
      deadline.abort(new Error('route timed out'));
      await waitUntil(() => harness.gate.active === 0);
      expect(harness.gate.active).toBe(0);
      timeout.mockRestore();

      const second = await harness.app.inject({
        method: 'GET',
        url: '/embed/writing-micro/v1/session/questions/1/image',
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(second.statusCode).toBe(200);
      expect(harness.gate.active).toBe(0);

      hung.resolve({ contentType: 'image/png', bytes: PNG_BYTES });
      expect((await first).statusCode).toBe(200);
      expect(harness.gate.active).toBe(0);
    } finally {
      timeout.mockRestore();
      await harness.app.close();
    }
  });

  it('rejects queued waiters with 503 SERVICE_OVERLOADED during preClose drain', async () => {
    const held = deferred<WritingEmbedConfig>();
    const harness = await createHarness({
      gateOptions: { maxConcurrent: 1, maxQueueSize: 2, maxWaitMs: 5_000 },
      findByEmbedId: async () => held.promise,
    });
    const entryUrl = `/embed/writing-micro/v1?e=${embed.embedId}&parent=${encodeURIComponent(embed.origins[0]!)}`;

    try {
      const { held: r1, waiting: r2 } = await holdEntryAndQueue(
        harness,
        entryUrl,
      );

      const closing = harness.app.close();
      await waitUntil(() => harness.gate.queued === 0);
      const drained = await r2;
      expect(drained.statusCode).toBe(503);
      expect(Number(drained.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(drained.json()).toMatchObject({
        error: { code: 'SERVICE_OVERLOADED', retryable: true },
      });

      held.resolve(embed);
      expect((await r1).statusCode).toBe(200);
      await closing;
      expect(harness.gate.active).toBe(0);
      expect(harness.gate.queued).toBe(0);
    } finally {
      held.resolve(embed);
    }
  });
});
