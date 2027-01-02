import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { ConcurrencyLimiterPort } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import type { GradedAdmissionPort } from '@/modules/gateway/admission/application/graded-admission.port';
import type { OperationDispatcherPort } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type { IdempotencyAttemptInput } from '@/modules/idempotency/application/idempotency-repository.port';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import type { IdempotencyServicePort } from '@/modules/idempotency/application/idempotency-service.port';
import { completeRequestMetering } from '@/modules/metering/public/metering-completion';
import { addMeteringEvidence } from '@/modules/metering/public/metering-evidence';
import { MeteringService } from '@/modules/metering/usage-recording/application/metering.service';
import type { MeteringFinalizerPort } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { FakeRepository } from '../../../../../test/support/idempotency/idempotency-service.spec-support';
import {
  FakeUsageRepository,
  INERT_QUOTA_COUNTER,
} from '../../../../../test/support/metering/metering.service.spec-support';
import { createAdmissionGate } from './admission-gate.port';
import { GradedPipelineEngine } from './graded-pipeline-engine';
import {
  type GradedPipelineContext,
  completeGradedPipelineResponse,
} from './graded-pipeline.port';
import { GradingOrchestrator } from './grading-orchestrator';
import type { GradingOrchestratorPort } from './grading-orchestrator.port';
import type { OutstandingQuotaReservationsPort } from './outstanding-quota-reservations';

const operation = 'writing.task1.grade' as const;
const input = {
  question: 'Describe the chart.',
  chart_type: 'Line Graph' as const,
  essay: 'A clear response.',
  image_url: 'https://example.com/chart.png',
};

async function rejectedQuotaCount(): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith('aihub_rejected_total{reason="quota"} '),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

function expectDatabaseUnavailable(error: unknown): void {
  expect(error).toMatchObject({
    code: 'DATABASE_UNAVAILABLE',
    httpStatus: 503,
    retryable: true,
  });
  if (!(error instanceof AppError)) {
    throw new Error('expected AppError');
  }
  expect(error.retryAfterMs).toBeGreaterThanOrEqual(1_000);
  expect(error.retryAfterMs).toBeLessThan(2_000);
}

function replayOutageRepository() {
  const repository = new FakeRepository();
  repository.completedMatch = {
    responseStatus: 200,
    responseBody: { operation, data: { accepted: true } },
  };
  const findCompletedMatch = jest
    .spyOn(repository, 'findCompletedMatch')
    .mockRejectedValue(
      Object.assign(new Error('connection failure'), { code: '08006' }),
    );
  return { repository, findCompletedMatch };
}

function pipelineContext<K extends OperationId = typeof operation>(
  overrides: Partial<GradedPipelineContext<K>> & {
    readonly operation?: K;
  } = {},
): GradedPipelineContext<K> {
  return {
    requestId: 'req_pipeline',
    receivedAt: new Date('2026-11-03T00:00:00.000Z'),
    signal: new AbortController().signal,
    dispose: jest.fn(),
    operation: (overrides.operation ?? operation) as K,
    authenticated: {
      organizationId: 'org_acme',
      apiKeyId: 'ak_acme',
      environment: 'production',
      scopes: ['writing.grade'],
      rateLimitRpm: 60,
      maxConcurrent: 2,
      monthlyRequestQuota: 10,
      hardStopOnQuota: true,
      allowedEnvironments: ['production'],
    },
    identity: {
      userId: 'user_acme',
      organizationId: 'org_acme',
      scopes: [],
      mode: 'declared_id',
    },
    idempotencyKey: 'key-1',
    metering: {
      evidence: {
        operation,
        organizationId: 'org_acme',
        apiKeyId: 'ak_acme',
        environment: 'production',
        settled: false,
      },
      setDimensions: jest.fn(),
      addEvidence: jest.fn(),
      markCompletionStarted: jest.fn(),
      markCompletionSettled: jest.fn(),
    },
    registerResponseCompletion: () => undefined,
    markAdmission: jest.fn(),
    prepareInput: jest.fn(async () => ({ input })),
    ...overrides,
  };
}

function contextWithResponseCompletion(
  markCompletionSettled: () => void,
  registerResponseCompletion: (completion: () => Promise<void>) => void,
) {
  const baseContext = pipelineContext();
  return Object.assign(baseContext, {
    metering: {
      ...baseContext.metering,
      markCompletionSettled,
    },
    registerResponseCompletion,
  });
}

function engineWithRegisteredResponseCompletion() {
  const release = jest.fn(async () => undefined);
  const { engine } = engineWith({
    concurrency: {
      acquire: async () => ({ allowed: true, lease: { release } }),
    },
  });
  const markCompletionSettled = jest.fn();
  const completionHolder: {
    current?: () => Promise<void>;
  } = {};
  const context = contextWithResponseCompletion(
    markCompletionSettled,
    (completion) => {
      completionHolder.current = completion;
    },
  );
  return { completionHolder, context, engine, markCompletionSettled, release };
}

function engineWith(
  options: {
    readonly admission?: GradedAdmissionPort;
    readonly concurrency?: ConcurrencyLimiterPort;
    readonly idempotency?: IdempotencyServicePort;
    readonly orchestrator?: GradingOrchestratorPort;
    readonly reservations?: OutstandingQuotaReservationsPort;
    readonly suspension?: {
      isSuspended: jest.Mock | (() => Promise<boolean>);
    };
    readonly recordSuspensionRefusal?: jest.Mock;
    readonly now?: () => Date;
    readonly finalizer?: MeteringFinalizerPort;
  } = {},
) {
  const release = jest.fn(async () => undefined);
  const gate = createAdmissionGate({
    admission: options.admission ?? {
      consume: async () => ({ stage: 'admitted' }),
    },
    concurrencyLimiter: options.concurrency ?? {
      acquire: async () => ({ allowed: true, lease: { release } }),
    },
    operationSuspension: options.suspension ?? {
      isSuspended: async () => false,
    },
    recordSuspensionRefusal: options.recordSuspensionRefusal ?? jest.fn(),
  });
  const engine = new GradedPipelineEngine(
    options.orchestrator ??
      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- partial orchestrator fixture
      ({
        execute: async (command: { operation: OperationId }) => ({
          operation: command.operation,
          data: {} as never,
          downstreamMs: 2,
        }),
      } as unknown as GradingOrchestratorPort),
    options.finalizer ??
      // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- partial finalizer fixture
      ({
        finalize: jest.fn(async () => 'landed'),
      } as unknown as MeteringFinalizerPort),
    gate,
    options.idempotency ?? ({} as IdempotencyServicePort),
    options.reservations ?? { count: async () => 0 },
    options.now ?? (() => new Date()),
  );
  return { engine, release };
}

describe('GradedPipelineEngine', () => {
  it('ignores responses without a completion callback', async () => {
    await expect(completeGradedPipelineResponse({})).resolves.toBeUndefined();
  });

  it('releases the lease after response metering completes', async () => {
    const release = jest.fn(async () => undefined);
    const { engine } = engineWith({
      concurrency: {
        acquire: async () => ({ allowed: true, lease: { release } }),
      },
    });
    const markCompletionSettled = jest.fn();
    const context = pipelineContext({
      metering: {
        ...pipelineContext().metering,
        markCompletionSettled,
      },
    });

    const result = await engine.execute(context);
    expect(release).not.toHaveBeenCalled();
    await completeGradedPipelineResponse(result);
    expect(release).toHaveBeenCalledTimes(1);
    expect(markCompletionSettled).toHaveBeenCalledTimes(1);
  });

  it('releases the lease when the response consumer ignores the result callback', async () => {
    const {
      completionHolder,
      context,
      engine,
      markCompletionSettled,
      release,
    } = engineWithRegisteredResponseCompletion();

    await engine.execute(context);

    expect(completionHolder.current).toBeDefined();
    expect(release).not.toHaveBeenCalled();

    await completionHolder.current!();

    expect(release).toHaveBeenCalledTimes(1);
    expect(markCompletionSettled).toHaveBeenCalledTimes(1);
  });

  it('shares one release between the response fallback and result completion signal', async () => {
    const {
      completionHolder,
      context,
      engine,
      markCompletionSettled,
      release,
    } = engineWithRegisteredResponseCompletion();

    const result = await engine.execute(context);
    expect(completionHolder.current).toBeDefined();

    await Promise.all([
      completionHolder.current!(),
      completeGradedPipelineResponse(result),
    ]);

    expect(release).toHaveBeenCalledTimes(1);
    expect(markCompletionSettled).toHaveBeenCalledTimes(1);
  });

  it('never acquires concurrency after an admission refusal', async () => {
    const acquire = jest.fn();
    const { engine } = engineWith({
      admission: {
        consume: async () => ({ stage: 'rate_limit', retryAfterMs: 1_000 }),
      },
      concurrency: { acquire },
    });

    await expect(engine.execute(pipelineContext())).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('refuses a suspended operation before quota, admission, or dispatch', async () => {
    const count = jest.fn(async () => 0);
    const consume = jest.fn(async () => ({ stage: 'admitted' as const }));
    const execute = jest.fn();
    const recordSuspensionRefusal = jest.fn();
    const { engine } = engineWith({
      admission: { consume },
      reservations: { count },
      suspension: { isSuspended: async () => true },
      recordSuspensionRefusal,
      orchestrator: { execute } as unknown as GradingOrchestratorPort,
    });

    await expect(engine.execute(pipelineContext())).rejects.toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      retryable: true,
    });
    expect(count).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(recordSuspensionRefusal).toHaveBeenCalledWith(
      operation,
      'production',
      'suspended',
    );
  });

  it('subtracts outstanding job reservations from the monthly quota before admission', async () => {
    const consume = jest.fn(async () => ({ stage: 'admitted' as const }));
    const count = jest.fn(async () => 4);
    const { engine } = engineWith({
      admission: { consume },
      reservations: { count },
    });

    await engine.execute(pipelineContext());

    expect(count).toHaveBeenCalledWith({
      organizationId: 'org_acme',
      environment: 'production',
    });
    expect(consume).toHaveBeenCalledWith(
      expect.objectContaining({ monthlyRequestQuota: 6 }),
    );
  });

  it('admits a stored-result read without reservations, quota, or model access, but with concurrency', async () => {
    const consume = jest.fn(async () => ({ stage: 'admitted' as const }));
    const count = jest.fn(async () => 10);
    const acquire = jest.fn(async () => ({
      allowed: true as const,
      lease: { release: async () => undefined },
    }));
    const { engine } = engineWith({
      admission: { consume },
      reservations: { count },
      concurrency: { acquire },
    });

    const context = pipelineContext({
      operation: 'speaking.v2.response-get',
      authenticated: {
        ...pipelineContext().authenticated,
        monthlyRequestQuota: 0,
      },
      prepareInput: jest.fn(async () => ({ input: {} as never })),
    });

    const result = await engine.execute(context);

    expect(count).not.toHaveBeenCalled();
    expect(consume).toHaveBeenCalledWith(
      expect.objectContaining({ monthlyRequestQuota: null }),
    );
    expect(acquire).toHaveBeenCalledTimes(1);
    await completeGradedPipelineResponse(result);
  });

  it('refuses on quota when reservations exhaust it', async () => {
    const consume = jest.fn(
      async (input: { readonly monthlyRequestQuota: number | null }) =>
        input.monthlyRequestQuota === 0
          ? { stage: 'quota' as const, quota: 10 }
          : { stage: 'admitted' as const },
    );
    const { engine } = engineWith({
      admission: { consume },
      reservations: { count: async () => 10 },
    });

    await expect(engine.execute(pipelineContext())).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
    });
  });

  it('refuses a zero-quota Production Organization before reservations or admission', async () => {
    const consume = jest.fn(async () => ({ stage: 'admitted' as const }));
    const count = jest.fn(async () => 0);
    const context = pipelineContext();
    const { engine } = engineWith({
      admission: { consume },
      reservations: { count },
    });

    await expect(
      engine.execute({
        ...context,
        authenticated: { ...context.authenticated, monthlyRequestQuota: 0 },
      }),
    ).rejects.toMatchObject({
      code: 'PRODUCTION_ACCESS_REQUIRED',
      httpStatus: 403,
      retryable: false,
    });
    expect(count).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    // The body is parsed once only to look for a confirmed completed replay,
    // as at the quota stage; nothing was dispatched.
    expect(context.prepareInput).toHaveBeenCalledTimes(1);
  });

  it('keeps Sandbox grading for a zero-quota Organization', async () => {
    const count = jest.fn(async () => 0);
    const context = pipelineContext();
    const { engine } = engineWith({ reservations: { count } });

    await engine.execute({
      ...context,
      authenticated: {
        ...context.authenticated,
        environment: 'sandbox',
        monthlyRequestQuota: 0,
      },
    });

    expect(count).not.toHaveBeenCalled();
  });

  it('admits as quota-unverified when the reservation count is unavailable', async () => {
    const consume = jest.fn(async () => ({ stage: 'admitted' as const }));
    const { engine } = engineWith({
      admission: { consume },
      reservations: {
        count: async () => {
          throw new Error('store unavailable');
        },
      },
    });
    const addEvidence = jest.fn();
    const base = pipelineContext();
    const context = {
      ...base,
      metering: { ...base.metering, addEvidence },
    };

    await engine.execute(context);

    expect(consume).toHaveBeenCalledWith(
      expect.objectContaining({ monthlyRequestQuota: 10 }),
    );
    expect(addEvidence).toHaveBeenCalledWith({
      quotaUnverified: true,
    });
  });

  it('records model evidence when the result is available, before storage can fail (#498)', async () => {
    const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
    const execute = jest.fn(
      async (command: {
        onAiServiceResultAvailable?: (result: unknown) => void;
      }) => {
        command.onAiServiceResultAvailable?.({
          operation,
          data: {},
          downstreamMs: 7,
          usage,
          models: [{ provider: 'provider', name: 'model' }],
          aiProcessingMs: 4,
        });
        throw new AppError({
          code: 'DATABASE_UNAVAILABLE',
          message: 'Idempotency storage is unavailable',
          retryable: true,
        });
      },
    );
    const { engine } = engineWith({
      orchestrator: { execute } as unknown as GradingOrchestratorPort,
    });
    const addEvidence = jest.fn();
    const markCompletionStarted = jest.fn();
    const base = pipelineContext();
    const context = {
      ...base,
      metering: { ...base.metering, addEvidence, markCompletionStarted },
    };

    await expect(engine.execute(context)).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
    });

    expect(markCompletionStarted).toHaveBeenCalledTimes(1);
    expect(addEvidence).toHaveBeenCalledWith({
      modelCalled: true,
      downstreamMs: 7,
      usage,
      models: [{ provider: 'provider', name: 'model' }],
      aiProcessingMs: 4,
    });
  });

  it('does not read reservations for a sandbox key', async () => {
    const count = jest.fn(async () => 5);
    const { engine } = engineWith({ reservations: { count } });
    const context = pipelineContext();

    await engine.execute({
      ...context,
      authenticated: { ...context.authenticated, environment: 'sandbox' },
    });

    expect(count).not.toHaveBeenCalled();
  });

  // ADR-0053: the End-User ID is checked at the dispatch boundary too, so a
  // value the identity guard never saw cannot reach a provider (#1866).
  it.each([
    ['a control character', 'user\u0001id'],
    ['a space', 'user id'],
    ['an over-length value', 'u'.repeat(257)],
  ])('refuses %s before admission', async (_name, userId) => {
    const consume = jest.fn();
    const acquire = jest.fn();
    const execute = jest.fn();
    const { engine } = engineWith({
      admission: { consume },
      concurrency: { acquire },
      orchestrator: { execute } as unknown as GradingOrchestratorPort,
    });
    const context = pipelineContext({
      identity: { ...pipelineContext().identity, userId },
    });

    await expect(engine.execute(context)).rejects.toMatchObject({
      code: 'INVALID_USER_IDENTITY',
    });
    expect(consume).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
  it('keeps invalid input behind an exhausted quota', async () => {
    const findCompletedReplay = jest.fn();
    const { engine } = engineWith({
      admission: { consume: async () => ({ stage: 'quota', quota: 10 }) },
      idempotency: {
        findCompletedReplay,
      } as unknown as IdempotencyServicePort,
    });
    const context = pipelineContext({
      prepareInput: jest.fn().mockRejectedValue(
        new AppError({
          code: 'INVALID_REQUEST',
          message: 'Invalid request',
          retryable: false,
        }),
      ),
    });

    await expect(engine.execute(context)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
    });
    expect(findCompletedReplay).not.toHaveBeenCalled();
  });

  it('surfaces a retryable DATABASE_UNAVAILABLE when the completed-replay lookup fails at exhausted quota', async () => {
    const { repository, findCompletedMatch } = replayOutageRepository();
    const acquire = jest.fn();
    const execute = jest.fn();
    const { engine } = engineWith({
      admission: { consume: async () => ({ stage: 'quota', quota: 10 }) },
      concurrency: { acquire },
      idempotency: new IdempotencyService(repository),
      orchestrator: { execute } as unknown as GradingOrchestratorPort,
    });
    const context = pipelineContext();
    const quotaBefore = await rejectedQuotaCount();

    const error = await engine
      .execute(context)
      .catch((cause: unknown) => cause);

    expectDatabaseUnavailable(error);
    expect(findCompletedMatch).toHaveBeenCalledTimes(1);
    expect(acquire).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(await rejectedQuotaCount()).toBe(quotaBefore);
    expect(context.dispose).toHaveBeenCalledTimes(1);
  });

  it('surfaces a retryable DATABASE_UNAVAILABLE when the completed-replay lookup fails at zero Production quota', async () => {
    const { repository, findCompletedMatch } = replayOutageRepository();
    const consume = jest.fn(async () => ({ stage: 'admitted' as const }));
    const count = jest.fn(async () => 0);
    const acquire = jest.fn();
    const execute = jest.fn();
    const { engine } = engineWith({
      admission: { consume },
      reservations: { count },
      concurrency: { acquire },
      idempotency: new IdempotencyService(repository),
      orchestrator: { execute } as unknown as GradingOrchestratorPort,
    });
    const base = pipelineContext();
    const context = {
      ...base,
      authenticated: { ...base.authenticated, monthlyRequestQuota: 0 },
    };
    const quotaBefore = await rejectedQuotaCount();

    const error = await engine
      .execute(context)
      .catch((cause: unknown) => cause);

    expectDatabaseUnavailable(error);
    expect(findCompletedMatch).toHaveBeenCalledTimes(1);
    expect(count).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(await rejectedQuotaCount()).toBe(quotaBefore);
    expect(context.dispose).toHaveBeenCalledTimes(1);
  });

  it('refuses with QUOTA_EXCEEDED and increments the quota rejection metric when the replay store finds no match', async () => {
    const repository = new FakeRepository();
    const { engine } = engineWith({
      admission: { consume: async () => ({ stage: 'quota', quota: 10 }) },
      idempotency: new IdempotencyService(repository),
    });
    const quotaBefore = await rejectedQuotaCount();

    await expect(engine.execute(pipelineContext())).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
    });
    expect(repository.completedMatchInputs).toHaveLength(1);
    expect(await rejectedQuotaCount()).toBe(quotaBefore + 1);
  });

  it.each([
    ['Speaking without a replay operation', 'speaking.v2.question-grading'],
    ['Writing without an idempotency key', operation],
  ] as const)(
    'does not prepare the body for a quota refusal when %s',
    async (_label, operationId) => {
      const { engine } = engineWith({
        admission: { consume: async () => ({ stage: 'quota', quota: 10 }) },
      });
      const baseContext = pipelineContext({ operation: operationId });
      const { idempotencyKey: _idempotencyKey, ...context } = baseContext;

      await expect(engine.execute(context)).rejects.toMatchObject({
        code: 'QUOTA_EXCEEDED',
      });
      expect(context.prepareInput).not.toHaveBeenCalled();
    },
  );

  it('serves a confirmed completed Writing replay through an exhausted or zero quota', async () => {
    const replay = {
      responseStatus: 200,
      responseBody: { operation, data: { accepted: true } },
    };
    const findCompletedReplay = jest.fn(async () => replay);
    let completedReplay: unknown;
    const orchestrator = {
      execute: async (command: {
        operation: OperationId;
        completedReplay?: unknown;
      }) => {
        completedReplay = command.completedReplay;
        return { operation: command.operation, data: {}, downstreamMs: 1 };
      },
    } as unknown as GradingOrchestratorPort;

    for (const testCase of [
      { label: 'exhausted quota', quota: 10, environment: 'production' },
      { label: 'zero quota', quota: 0, environment: 'production' },
      { label: 'sandbox', quota: 10, environment: 'sandbox' },
    ] as const) {
      findCompletedReplay.mockClear();
      completedReplay = undefined;
      const { engine } = engineWith({
        admission: {
          consume: async () => ({ stage: 'quota', quota: testCase.quota }),
        },
        idempotency: {
          findCompletedReplay,
        } as unknown as IdempotencyServicePort,
        orchestrator,
      });
      const context = pipelineContext({
        authenticated: {
          ...pipelineContext().authenticated,
          environment: testCase.environment,
          ...(testCase.label === 'zero quota'
            ? { monthlyRequestQuota: 0 }
            : {}),
        },
      });

      const result = await engine.execute(context);

      expect(findCompletedReplay).toHaveBeenCalledWith({
        organizationId: 'org_acme',
        operation,
        environment: testCase.environment,
        actorId: 'user_acme',
        idempotencyKey: 'key-1',
        requestBody: input,
      });
      expect(completedReplay).toEqual(replay);
      await completeGradedPipelineResponse(result);
    }
  });

  it('releases a lease when input preparation fails after admission', async () => {
    const { engine, release } = engineWith();
    const context = pipelineContext({
      prepareInput: jest.fn().mockRejectedValue(
        new AppError({
          code: 'INVALID_REQUEST',
          message: 'Invalid request',
          retryable: false,
        }),
      ),
    });

    await expect(engine.execute(context)).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(context.dispose).toHaveBeenCalledTimes(1);
  });

  it('uses the injected clock for quota refusal timestamps', async () => {
    const fixed = new Date('2026-11-03T00:00:00.000Z');
    const { engine } = engineWith({
      admission: { consume: async () => ({ stage: 'quota', quota: 10 }) },
      now: () => fixed,
    });

    const error = await engine
      .execute(pipelineContext())
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'QUOTA_EXCEEDED' });
    if (!(error instanceof AppError)) {
      throw new Error('expected AppError');
    }
    // retryAfterMs = Dec 1 00:00 UTC - Nov 3 00:00 UTC = 28 days, plus stable offset [0,10m)
    const retryAfterMs: number = error.retryAfterMs ?? Number.NaN;
    expect(retryAfterMs).toBeGreaterThanOrEqual(28 * 24 * 60 * 60 * 1000);
    expect(retryAfterMs).toBeLessThan(
      28 * 24 * 60 * 60 * 1000 + 10 * 60 * 1000,
    );
  });

  it('holds the lease for detached idempotent work until background settlement', async () => {
    let background:
      | { started(): void; settled(): void | Promise<void> }
      | undefined;
    const orchestrator = {
      execute: async (command: { backgroundLifecycle?: typeof background }) => {
        background = command.backgroundLifecycle;
        background?.started();
        throw new AppError({
          code: 'AI_SERVICE_TIMEOUT',
          message: 'Timed out',
          retryable: true,
        });
      },
    } as unknown as GradingOrchestratorPort;
    const { engine, release } = engineWith({ orchestrator });

    await expect(engine.execute(pipelineContext())).rejects.toMatchObject({
      code: 'AI_SERVICE_TIMEOUT',
    });
    expect(release).not.toHaveBeenCalled();
    await background?.settled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('snapshots stored metering evidence from the request evidence on completion (#510)', async () => {
    let storeMeteringEvidence:
      | ((snapshot: {
          completion: 'foreground' | 'background_completion';
          completedAt: Date;
          usage?: { inputTokens?: number };
          downstreamMs?: number;
        }) => unknown)
      | undefined;
    const orchestrator = {
      execute: async (command: {
        storeMeteringEvidence?: typeof storeMeteringEvidence;
      }) => {
        storeMeteringEvidence = command.storeMeteringEvidence;
        return { operation, data: {} as never, downstreamMs: 2 };
      },
    } as unknown as GradingOrchestratorPort;
    const { engine } = engineWith({ orchestrator });

    await engine.execute(pipelineContext());

    expect(storeMeteringEvidence).toBeDefined();
    const completedAt = new Date('2026-11-03T00:00:05.000Z');
    expect(
      storeMeteringEvidence?.({
        completion: 'foreground',
        completedAt,
        usage: { inputTokens: 10 },
        downstreamMs: 80,
      }),
    ).toMatchObject({
      requestId: 'req_pipeline',
      organizationId: 'org_acme',
      apiKeyId: 'ak_acme',
      operation,
      environment: 'production',
      outcome: 'success',
      httpStatus: 200,
      usage: { inputTokens: 10 },
      downstreamMs: 80,
      totalMs: 5_000,
      occurredAt: completedAt.toISOString(),
      billingBasis: 'response',
      modelCalled: true,
      billableRequests: 1,
    });
    expect(
      storeMeteringEvidence?.({
        completion: 'background_completion',
        completedAt,
      }),
    ).toMatchObject({
      requestId: 'req_pipeline:background',
      billingBasis: 'background_completion',
    });
  });
});

describe('GradedPipelineEngine with unstored completion (#498)', () => {
  const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };

  class TransientStorageRepository extends FakeRepository {
    completeAttempts = 0;
    markFailedCount = 0;

    override complete(): Promise<void> {
      this.completeAttempts += 1;
      return Promise.reject(
        Object.assign(new Error('Connection terminated unexpectedly'), {
          name: 'PrismaClientInitializationError',
          code: 'P1001',
        }),
      );
    }

    override async markFailed(
      markFailedInput: IdempotencyAttemptInput,
    ): Promise<void> {
      this.markFailedCount += 1;
      return super.markFailed(markFailedInput);
    }
  }

  function dispatchResult() {
    return {
      operation,
      data: {},
      downstreamMs: 7,
      usage,
      models: [{ provider: 'provider', name: 'model' }],
      aiProcessingMs: 4,
    };
  }

  function setup(dispatch: () => Promise<unknown>) {
    const repository = new TransientStorageRepository();
    const usageRepository = new FakeUsageRepository();
    const metering = new MeteringService(
      usageRepository,
      undefined,
      INERT_QUOTA_COUNTER,
    );
    const dispatcher = {
      dispatch: jest.fn(dispatch),
    } as unknown as OperationDispatcherPort;
    const orchestrator = new GradingOrchestrator(
      dispatcher,
      new IdempotencyService(repository),
      { [operation]: { ...OPERATION_CATALOG[operation], timeoutMs: 100 } },
    );
    const { engine } = engineWith({ orchestrator, finalizer: metering });
    const base = pipelineContext();
    const evidence = base.metering.evidence;
    if (evidence === undefined) throw new Error('metering evidence missing');
    const request = { aihubMetering: evidence };
    const context = {
      ...base,
      metering: {
        ...base.metering,
        addEvidence: (evidence: Parameters<typeof addMeteringEvidence>[1]) =>
          addMeteringEvidence(request, evidence),
      },
    };
    return {
      repository,
      usageRepository,
      metering,
      engine,
      context,
      evidence,
    };
  }

  it('records modelCalled with usage when foreground storage is exhausted', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-03T00:00:00.000Z'));
    try {
      const dispatch = jest.fn(async () => dispatchResult());
      const {
        repository,
        usageRepository,
        metering,
        engine,
        context,
        evidence,
      } = setup(dispatch);

      const outcome = engine.execute(context).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(100);

      expect(await outcome).toMatchObject({
        code: 'DATABASE_UNAVAILABLE',
        httpStatus: 503,
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(repository.completeAttempts).toBeGreaterThan(1);
      expect(repository.markFailedCount).toBe(1);
      expect(evidence.modelCalled).toBe(true);
      expect(evidence.usage).toEqual(usage);

      await completeRequestMetering(evidence, metering, {
        requestId: context.requestId,
        outcome: 'internal_error',
        httpStatus: 503,
        errorCode: 'DATABASE_UNAVAILABLE',
        totalMs: 100,
      });

      expect(usageRepository.records).toEqual([
        expect.objectContaining({
          requestId: 'req_pipeline',
          outcome: 'internal_error',
          httpStatus: 503,
          errorCode: 'DATABASE_UNAVAILABLE',
          billableRequests: 0,
          usage,
          meteringStatus: 'complete',
        }),
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('writes a non-billable background record when background storage is exhausted', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-03T00:00:00.000Z'));
    try {
      let resolveDispatch:
        | ((value: ReturnType<typeof dispatchResult>) => void)
        | undefined;
      const dispatch = jest.fn(
        () =>
          new Promise<ReturnType<typeof dispatchResult>>((resolve) => {
            resolveDispatch = resolve;
          }),
      );
      const { usageRepository, engine, context } = setup(dispatch);

      const outcome = engine.execute(context).catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(100);
      expect(await outcome).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

      resolveDispatch?.(dispatchResult());
      await jest.advanceTimersByTimeAsync(200);

      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(usageRepository.records).toEqual([
        expect.objectContaining({
          requestId: 'req_pipeline:background',
          outcome: 'internal_error',
          httpStatus: 503,
          errorCode: 'DATABASE_UNAVAILABLE',
          billableRequests: 0,
          billingBasis: 'background_completion',
          usage,
          meteringStatus: 'complete',
        }),
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
