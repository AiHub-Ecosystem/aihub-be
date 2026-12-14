import { Logger } from '@nestjs/common';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { trace } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import { PARAMS_PROVIDER_TOKEN, Logger as PinoNestLogger } from 'nestjs-pino';

import { AppModule } from '@/app.module';
import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { PUBLIC_ROUTES } from '@/catalog/public-routes';
import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  createNestPinoOptions,
  createRequestLogging,
} from '@/common/observability/logging/request-logger';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { registerMetricsRoute } from '@/common/observability/metrics/metrics.route';
import { generateRequestId } from '@/common/request-context/request-id';
import { appConfig } from '@/config/runtime-configuration';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import {
  type DispatchResult,
  OPERATION_DISPATCHER,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyExecution,
  type IdempotencyExecutionInput,
  type IdempotencyReplayDecoder,
  type IdempotencyServicePort,
  type IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from '@/modules/metering/public/metering-finalizer';
import { QUOTA_COUNTER } from '@/modules/metering/public/quota-counter';
import {
  UNDELIVERED_RESPONSE_REPOSITORY,
  type UndeliveredResponseRecord,
} from '@/modules/metering/usage-recording/application/ports/undelivered-response-repository.port';
import {
  USAGE_REPOSITORY,
  type UsageRecord,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { registerRequestHooks } from '@/register-request-hooks';

export const GRADE_OPERATION = OPERATION_CATALOG['writing.task1.grade'];
export const GRADE_URL = GRADE_OPERATION.path;
export const GRADE_BODY_LIMIT = GRADE_OPERATION.maxBodyBytes;
export const RENAMABLE_ORGANIZATION =
  PUBLIC_ROUTES['organizations.rename'].path;
export const API_KEY_ID = 'ak_request_completion_test';
export const API_KEY_VALUE = 'request-completion-secret-marker';

export const VALID_BODY = {
  question: 'Describe the chart.',
  chart_type: 'Bar Chart',
  essay: 'A clear essay.',
  image_url: 'https://example.com/chart.png',
};

export const REQUEST_ID_PATTERN = /^req_[0-9A-HJKMNP-TV-Z]{26}$/;
export const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;

export function matchesPattern(value: unknown, pattern: RegExp): boolean {
  return typeof value === 'string' && pattern.test(value);
}

/** Stands in for container stdout, so assertions read the real log lines. */
export class CapturedLog {
  private readonly lines: string[] = [];

  write(line: string): void {
    this.lines.push(line);
  }

  reset(): void {
    this.lines.length = 0;
  }

  all(): Record<string, unknown>[] {
    return this.lines.map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        throw new Error('expected every log line to be a JSON object');
      }

      return parsed;
    });
  }

  completions(): Record<string, unknown>[] {
    return this.all().filter((line) => line['event'] === 'request_completed');
  }

  /**
   * The single completion event a response produced. Counting lines is how an
   * operator counts requests, so a test that reads one is also asserting there
   * was exactly one.
   */
  only(): Record<string, unknown> {
    const completions = this.completions();
    const [completion] = completions;
    if (completions.length !== 1 || completion === undefined) {
      throw new Error(
        `expected exactly one request_completed line, wrote ${completions.length}`,
      );
    }

    return completion;
  }
}

const GRADED_RESPONSE: DispatchResult<unknown> = {
  operation: 'writing.task1.grade',
  data: { accepted: true },
  downstreamMs: 7,
};

const testApiKeyAuthenticator: ApiKeyAuthenticatorPort = {
  authenticate: ({ environment, value }) => {
    if (value.length === 0) {
      return Promise.reject(
        new AppError({
          code: 'UNAUTHORIZED',
          message: 'API key is invalid',
          retryable: false,
        }),
      );
    }

    return Promise.resolve({
      organizationId: 'org_local-development',
      apiKeyId: API_KEY_ID,
      environment,
      scopes: [GRADE_OPERATION.requiredScope],
      rateLimitRpm: 60,
      maxConcurrent: 1,
      monthlyRequestQuota: null,
      hardStopOnQuota: false,
      allowedEnvironments: ['production'],
    });
  },
};

/** A dispatcher whose next answer the test chooses, so one seam covers every outcome. */
export class ScriptedDispatcher {
  /** The lifecycle signal of the most recent dispatch, so a test can wait until the server observes a disconnect. */
  dispatchSignal: AbortSignal | undefined = undefined;

  private behaviour: (signal: AbortSignal) => Promise<DispatchResult<unknown>> =
    () => Promise.resolve(GRADED_RESPONSE);

  failWith(error: unknown, logFailure = false): void {
    this.behaviour = () => {
      if (logFailure) {
        new Logger('HttpOperationDispatcher').error({
          event: 'downstream_failed',
        });
      }
      return Promise.reject(error);
    };
  }

  succeed(): void {
    this.behaviour = () => Promise.resolve(GRADED_RESPONSE);
  }

  /** Holds the next dispatch until `release` is called, so a client can leave first. */
  stall(): { readonly started: Promise<void>; readonly release: () => void } {
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.behaviour = async (signal) => {
      this.dispatchSignal = signal;
      started();
      await gate;
      return GRADED_RESPONSE;
    };

    return { started: startedPromise, release };
  }

  /**
   * Holds the next dispatch until the request signal aborts, then fails —
   * the shape of a synchronous downstream call whose caller left (the
   * Speaking case): resolution carries the signal so the test can abort it.
   */
  stallUntilSignalAborts(error: unknown): {
    readonly started: Promise<AbortSignal>;
  } {
    let started: (signal: AbortSignal) => void = () => undefined;
    const startedPromise = new Promise<AbortSignal>((resolve) => {
      started = resolve;
    });
    this.behaviour = async (signal) => {
      this.dispatchSignal = signal;
      started(signal);
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw error;
    };

    return { started: startedPromise };
  }

  dispatch = (
    _operation: OperationId,
    _input: unknown,
    context: { readonly signal: AbortSignal },
  ): Promise<DispatchResult<unknown>> => this.behaviour(context.signal);
}

/** A metering repository that can be armed to reject, so the real MeteringService runs. */
export class ScriptedUsageRepository {
  readonly records: UsageRecord[] = [];
  private failing = false;
  delayMs = 0;

  failInserts(): void {
    this.failing = true;
  }

  succeed(): void {
    this.failing = false;
  }

  async insert(record: UsageRecord): Promise<void> {
    if (this.failing) {
      throw new Error('metering store unavailable');
    }

    if (this.delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.delayMs)); // real-timer-ok: latency assertions measure wall-clock request time
    }
    this.records.push(record);
  }
}

/** Undelivered-response counterpart of {@link ScriptedUsageRepository}. */
export class ScriptedUndeliveredRepository {
  readonly records: UndeliveredResponseRecord[] = [];
  private failing = false;

  failInserts(): void {
    this.failing = true;
  }

  succeed(): void {
    this.failing = false;
  }

  async insert(record: UndeliveredResponseRecord): Promise<void> {
    if (this.failing) {
      throw new Error('metering store unavailable');
    }
    this.records.push(record);
  }
}

export const knobs = {
  idempotencyDelayMs: 0,
  idempotencyReplay: false,
  retryBudgetUnavailable: false,
  admissionDelayMs: 0,
  admissionRefusalDelayMs: 0,
  permitReleaseDelayMs: 0,
  permitReleaseUnavailable: false,
};
const idempotency = {
  async execute<T>(
    input: IdempotencyExecutionInput,
    work: IdempotencyWork<T>,
    _decodeReplay: IdempotencyReplayDecoder<T>,
  ): Promise<IdempotencyExecution<T>> {
    if (knobs.idempotencyDelayMs > 0) {
      await new Promise<void>(
        (resolve) => setTimeout(resolve, knobs.idempotencyDelayMs), // real-timer-ok: latency assertions measure wall-clock request time
      );
    }
    return {
      result: await work({
        signal: input.signal,
        deadlineAt: input.deadlineAt,
      }),
      replay: knobs.idempotencyReplay,
    };
  },
} satisfies IdempotencyServicePort;

/** Total observations of a counter family, summed across its label sets. */
export async function metricValue(
  _application: NestFastifyApplication,
  name: string,
  labels?: Record<string, string>,
): Promise<number> {
  const body = await getMetrics();
  const selector =
    labels === undefined
      ? `${name}{`
      : `${name}{${Object.entries(labels)
          .map(([key, value]) => `${key}="${value}"`)
          .join(',')}} `;
  const lines = String(body)
    .split('\n')
    .filter((line) => line.startsWith(selector));

  return lines.reduce((total, line) => {
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    return Number.isFinite(value) ? total + value : total;
  }, 0);
}

export type MutableRuntimeConfiguration = {
  -readonly [Key in keyof ReturnType<typeof appConfig>]: ReturnType<
    typeof appConfig
  >[Key];
};

export interface RequestCompletionHarness {
  readonly app: NestFastifyApplication;
  readonly log: CapturedLog;
  readonly exporter: InMemorySpanExporter;
  readonly dispatcher: ScriptedDispatcher;
  readonly usageRepository: ScriptedUsageRepository;
  readonly undeliveredRepository: ScriptedUndeliveredRepository;
  readonly runtimeConfiguration: MutableRuntimeConfiguration;
  reset(): void;
  close(): Promise<void>;
}

// One exporter for every harness in the process: the global tracer provider
// is won by the first SDK started, so later SDKs must feed the same exporter
// for their spans to be observable.
const sharedExporter = new InMemorySpanExporter();

export let app!: NestFastifyApplication;
export let log!: CapturedLog;
export let exporter!: InMemorySpanExporter;
export let dispatcher!: ScriptedDispatcher;
export let usageRepository!: ScriptedUsageRepository;
export let undeliveredRepository!: ScriptedUndeliveredRepository;
export let runtimeConfiguration!: RequestCompletionHarness['runtimeConfiguration'];

let activeHarness: RequestCompletionHarness | undefined;

/**
 * Boots one harness for the calling spec file and publishes its pieces as
 * this module's live bindings, so spec bodies keep their bare names.
 * Registered inside the file's describe; bun runs spec files sequentially
 * in one process, and the shared exporter keeps spans observable.
 */
export function registerCompletionLogHarness(): void {
  beforeAll(async () => {
    activeHarness = await createRequestCompletionHarness();
    app = activeHarness.app;
    log = activeHarness.log;
    exporter = activeHarness.exporter;
    dispatcher = activeHarness.dispatcher;
    usageRepository = activeHarness.usageRepository;
    undeliveredRepository = activeHarness.undeliveredRepository;
    runtimeConfiguration = activeHarness.runtimeConfiguration;
  });
  afterAll(async () => {
    await activeHarness?.close();
  });
  beforeEach(() => {
    activeHarness?.reset();
  });
}
export async function createRequestCompletionHarness(): Promise<RequestCompletionHarness> {
  const log = new CapturedLog();
  const exporter = sharedExporter;
  const dispatcher = new ScriptedDispatcher();
  const usageRepository = new ScriptedUsageRepository();
  const undeliveredRepository = new ScriptedUndeliveredRepository();
  const runtimeConfiguration: MutableRuntimeConfiguration = {
    ...appConfig(),
    NODE_ENV: 'test',
    AIHUB_ALLOW_UNAUTHENTICATED_DEV: true,
  };

  // A real SDK, so the span the request runs inside — and therefore the
  // trace id on its completion line — is a genuine one.
  const sdk = new NodeSDK({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
    instrumentations: [],
  });
  sdk.start();

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(PARAMS_PROVIDER_TOKEN)
    .useValue(createNestPinoOptions('info', log))
    .overrideProvider(appConfig.KEY)
    .useValue(runtimeConfiguration)
    .overrideProvider(USAGE_REPOSITORY)
    .useValue(usageRepository)
    .overrideProvider(UNDELIVERED_RESPONSE_REPOSITORY)
    .useValue(undeliveredRepository)
    // Keeps the real MeteringService — which owns the failure logger this
    // test observes — without any provider reaching for Redis.
    .overrideProvider(QUOTA_COUNTER)
    .useValue({
      read: () => Promise.resolve(0),
      increment: () => Promise.resolve(),
    })
    .overrideProvider(OPERATION_DISPATCHER)
    .useValue(dispatcher)
    .overrideProvider(IDEMPOTENCY_SERVICE)
    .useValue(idempotency)
    .overrideProvider(API_KEY_AUTHENTICATOR)
    .useValue(testApiKeyAuthenticator)
    .overrideProvider(GRADED_ADMISSION)
    .useValue({
      consume: async () => {
        if (knobs.admissionDelayMs > 0) {
          await new Promise<void>(
            (resolve) => setTimeout(resolve, knobs.admissionDelayMs), // real-timer-ok: latency assertions measure wall-clock request time
          );
        }
        if (knobs.admissionRefusalDelayMs > 0) {
          await new Promise<void>(
            (resolve) => setTimeout(resolve, knobs.admissionRefusalDelayMs), // real-timer-ok: latency assertions measure wall-clock request time
          );
          throw new AppError({
            code: 'QUOTA_EXCEEDED',
            message: 'Monthly request quota exceeded',
            retryable: true,
          });
        }
        if (knobs.retryBudgetUnavailable) {
          throw new AppError({
            code: 'REDIS_UNAVAILABLE',
            message: 'Grading controls are temporarily unavailable',
            retryable: true,
            retryAfterMs: 1_000,
          });
        }
        return { stage: 'admitted' };
      },
    })
    .overrideProvider(CONCURRENCY_LIMITER)
    .useValue({
      acquire: async () => ({
        allowed: true,
        lease: {
          release: async () => {
            if (knobs.permitReleaseDelayMs > 0) {
              await new Promise<void>(
                (resolve) => setTimeout(resolve, knobs.permitReleaseDelayMs), // real-timer-ok: latency assertions measure wall-clock request time
              );
            }
            if (knobs.permitReleaseUnavailable) {
              throw new AppError({
                code: 'REDIS_UNAVAILABLE',
                message: 'Grading controls are temporarily unavailable',
                retryable: true,
                retryAfterMs: 1_000,
              });
            }
          },
        },
      }),
    })
    .compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      ...createRequestLogging(log),
      trustProxy: '127.0.0.1',
      genReqId: () => generateRequestId(),
    }),
    { bufferLogs: true },
  );
  app.useLogger(app.get(PinoNestLogger));

  // The same hooks, in the same order, as the application bootstrap.
  const fastify = app.getHttpAdapter().getInstance();
  const meteringFinalizer = app.get<MeteringFinalizerPort>(METERING_FINALIZER, {
    strict: false,
  });
  registerRequestHooks(
    fastify,
    trace.getTracer('aihub.request.test'),
    undefined,
    undefined,
    meteringFinalizer === undefined
      ? undefined
      : async (input) => {
          await meteringFinalizer.recordUndeliveredResponse(input);
        },
  );
  registerMetricsRoute(fastify);

  await app.init();
  await fastify.ready();
  await app.listen(0, '127.0.0.1');

  return {
    app,
    log,
    exporter,
    dispatcher,
    usageRepository,
    undeliveredRepository,
    runtimeConfiguration,
    reset() {
      dispatcher.succeed();
      usageRepository.succeed();
      undeliveredRepository.succeed();
      undeliveredRepository.records.length = 0;
      knobs.idempotencyDelayMs = 0;
      knobs.idempotencyReplay = false;
      knobs.retryBudgetUnavailable = false;
      knobs.admissionDelayMs = 0;
      knobs.admissionRefusalDelayMs = 0;
      knobs.permitReleaseDelayMs = 0;
      knobs.permitReleaseUnavailable = false;
      usageRepository.delayMs = 0;
      usageRepository.records.length = 0;
      log.reset();
      exporter.reset();
    },
    async close() {
      await app.close();
      await sdk.shutdown();
    },
  };
}
/** One unmatched 200 with no completion line, counted once under `unmatched`. */
export async function expectUnmatchedOkWithoutCompletion(
  application: NestFastifyApplication,
  captured: CapturedLog,
  url: string,
): Promise<void> {
  const before = await metricValue(application, 'aihub_requests_total');
  const unmatchedBefore = await metricValue(
    application,
    'aihub_requests_total',
    {
      operation: 'unmatched',
      status: '200',
      outcome: 'success',
    },
  );
  const response = await application.inject({ method: 'GET', url });

  expect(response.statusCode).toBe(200);
  expect(await metricValue(application, 'aihub_requests_total')).toBe(
    before + 1,
  );
  expect(
    await metricValue(application, 'aihub_requests_total', {
      operation: 'unmatched',
      status: '200',
      outcome: 'success',
    }),
  ).toBe(unmatchedBefore + 1);
  expect(captured.completions()).toHaveLength(0);
}
