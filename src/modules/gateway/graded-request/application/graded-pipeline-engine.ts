import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { withStageSpan } from '@/common/observability/tracing/with-stage-span';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import {
  invalidDeclaredUserId,
  isEndUserId,
} from '@/common/security/end-user-id';
import type { ConcurrencyLease } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import type { OperationEnvironment } from '@/modules/gateway/admission/application/operation-suspension.port';
import type {
  RequestFor,
  ResponseFor,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type {
  IdempotencyBackgroundLifecycle,
  IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import { resolveIdempotencyKey } from '@/modules/idempotency/public/idempotency-key';
import { billBackgroundCompletion } from '@/modules/metering/public/background-completion-billing';
import { storeMeteringEvidenceForRequest } from '@/modules/metering/public/stored-metering-evidence';
import type { MeteringFinalizerPort } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import type { AdmissionGatePort } from './admission-gate.port';
import {
  type AdmitGradedRequestInput,
  gradedAdmissionPolicy,
  gradedAdmissionRefusal,
  productionAccessRequired,
} from './admit-graded-request';
import {
  findCompletedWritingReplay,
  isCompletedWritingReplayEligible,
} from './completed-writing-replay';
import { dispatchResultEvidence } from './dispatch-result-evidence';
import {
  GRADED_PIPELINE_COMPLETION,
  type GradedPipelineCompletion,
  type GradedPipelineContext,
  type GradedPipelineDispatchResult,
  type GradedPipelineEnginePort,
  type GradedPipelineMetering,
  type PreparedGradedInput,
} from './graded-pipeline.port';
import type { GradingOrchestratorPort } from './grading-orchestrator.port';
import type { OutstandingQuotaReservationsPort } from './outstanding-quota-reservations';

interface ConcurrencyPermitLifecycle extends IdempotencyBackgroundLifecycle {
  requestFinished(): Promise<void>;
  isReleased(): boolean;
}

function concurrencyLimited(retryAfterMs: number): AppError {
  return new AppError({
    code: 'CONCURRENCY_LIMIT',
    message: 'Concurrency limit exceeded',
    retryable: true,
    retryAfterMs,
  });
}

function concurrencyPermit(
  lease: ConcurrencyLease,
): ConcurrencyPermitLifecycle {
  let backgroundStarted = false;
  let backgroundSettled = false;
  let requestSettled = false;
  let releaseAttempt: Promise<void> | undefined;
  let released = false;

  const releaseIfSettled = async (): Promise<void> => {
    if (releaseAttempt !== undefined) return releaseAttempt;
    if (!requestSettled || (backgroundStarted && !backgroundSettled)) {
      return Promise.resolve();
    }
    releaseAttempt = Promise.resolve()
      .then(async () => lease.release())
      .then(() => {
        released = true;
        return undefined;
      });
    return releaseAttempt;
  };

  return {
    started: () => {
      if (backgroundStarted) return;
      backgroundStarted = true;
      backgroundWorkStarted();
    },
    settled: async () => {
      if (backgroundSettled) return releaseAttempt ?? Promise.resolve();
      backgroundSettled = true;
      try {
        await releaseIfSettled();
      } finally {
        if (backgroundStarted) backgroundWorkSettled();
      }
    },
    requestFinished: async () => {
      requestSettled = true;
      await releaseIfSettled();
    },
    isReleased: () => released,
  };
}

function idempotencyKeyForAdmission<K extends OperationId>(
  operation: K,
  rawKey: string | undefined,
): string | undefined {
  if (
    OPERATION_CATALOG[operation].idempotency === 'none' ||
    rawKey === undefined
  ) {
    return undefined;
  }
  try {
    return resolveIdempotencyKey(operation, rawKey);
  } catch (error) {
    if (error instanceof AppError && error.code === 'INVALID_REQUEST') {
      return undefined;
    }
    throw error;
  }
}

/** Owns admission, concurrency, dispatch, replay, metering and late settlement for graded routes. */
export class GradedPipelineEngine implements GradedPipelineEnginePort {
  constructor(
    private readonly orchestrator: GradingOrchestratorPort,
    private readonly finalizer: MeteringFinalizerPort,
    private readonly gate: AdmissionGatePort,
    private readonly idempotency: IdempotencyServicePort,
    private readonly reservations: OutstandingQuotaReservationsPort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute<K extends OperationId>(
    context: GradedPipelineContext<K>,
  ): Promise<GradedPipelineDispatchResult<ResponseFor<K>>> {
    const { operation, authenticated, identity, metering } = context;
    let prepared: PreparedGradedInput<RequestFor<K>> | undefined;
    let permit: ConcurrencyPermitLifecycle | undefined;
    let idempotencyKey: string | undefined;
    // A holder, not a local: the replay is resolved inside the gate's quota
    // callback, which TypeScript does not count as an assignment when it
    // narrows the local to `undefined`.
    const replay: {
      completed?: Awaited<ReturnType<typeof findCompletedWritingReplay>>;
    } = {};
    let releaseTransferred = false;

    const stageAttributes = { 'aihub.operation': operation };
    const prepare = async () =>
      withStageSpan('graded.prepare_input', stageAttributes, async () =>
        context.prepareInput(context.signal),
      );

    try {
      const userId = identity.userId;
      if (userId.trim().length === 0) {
        throw userIdentityRequired();
      }
      if (!isEndUserId(userId)) {
        throw invalidDeclaredUserId();
      }
      const requestEnvironment: OperationEnvironment =
        authenticated.environment === AIHUB_ENVIRONMENT.sandbox
          ? 'sandbox'
          : 'production';

      const admissionIdempotencyKey = idempotencyKeyForAdmission(
        operation,
        context.idempotencyKey,
      );
      const requestedInput: AdmitGradedRequestInput = {
        apiKeyId: authenticated.apiKeyId,
        rateLimitRpm: authenticated.rateLimitRpm,
        ...(authenticated.sandboxRateLimitRpm === undefined
          ? {}
          : { sandboxRateLimitRpm: authenticated.sandboxRateLimitRpm }),
        organizationId: authenticated.organizationId,
        requestId: context.requestId,
        operation,
        ...(admissionIdempotencyKey === undefined
          ? {}
          : { idempotencyKey: admissionIdempotencyKey }),
        environment: requestEnvironment,
        monthlyRequestQuota: authenticated.monthlyRequestQuota,
        hardStopOnQuota: authenticated.hardStopOnQuota,
      };
      const policy = gradedAdmissionPolicy(requestedInput);
      metering.setDimensions({
        operation,
        identityMode: identity.mode,
        retryBudget: policy.retryBudget,
      });

      const decision = await withStageSpan(
        'graded.admission',
        stageAttributes,
        async () =>
          this.gate.admit(
            {
              operation,
              environment: requestEnvironment,
              requestedInput,
              quota: policy.quota,
              countReserved: async () =>
                await this.reservations.count({
                  organizationId: authenticated.organizationId,
                  environment: requestedInput.environment,
                }),
              maxConcurrent: authenticated.maxConcurrent,
            },
            async () => {
              if (
                !isCompletedWritingReplayEligible(
                  operation,
                  requestedInput.idempotencyKey,
                )
              ) {
                return false;
              }
              let candidate: PreparedGradedInput<RequestFor<K>>;
              try {
                candidate = await prepare();
              } catch {
                // A quota bypass requires a valid body and a confirmed stored replay.
                return false;
              }
              prepared = candidate;
              replay.completed = await findCompletedWritingReplay(
                this.idempotency,
                {
                  organizationId: authenticated.organizationId,
                  operation,
                  environment: requestEnvironment,
                  idempotencyKey: requestedInput.idempotencyKey,
                  actorId: userId,
                  requestBody: candidate.input,
                },
              );
              return replay.completed !== undefined;
            },
          ),
      );
      context.onRateLimitStanding?.(decision.rate);
      if (decision.kind === 'refused') {
        // The gate's refusal union includes `production_access`, which the
        // public refusal mapping does not know; everything else maps as before.
        switch (decision.stage) {
          case 'concurrency':
            recordRejected('concurrency');
            throw concurrencyLimited(decision.retryAfterMs);
          case 'production_access':
            throw productionAccessRequired();
          case 'rate_limit':
            context.markAdmission();
            recordRejected('rate_limit');
            throw gradedAdmissionRefusal(
              { stage: 'rate_limit', retryAfterMs: decision.retryAfterMs },
              authenticated.organizationId,
              () => this.now(),
            );
          case 'retry_budget':
            context.markAdmission();
            throw gradedAdmissionRefusal(
              { stage: 'retry_budget', retryAfterMs: decision.retryAfterMs },
              authenticated.organizationId,
              () => this.now(),
            );
          case 'quota':
            context.markAdmission();
            recordRejected('quota');
            throw gradedAdmissionRefusal(
              { stage: 'quota', quota: decision.quota },
              authenticated.organizationId,
              () => this.now(),
            );
        }
      }

      metering.addEvidence({ quotaTracked: policy.quotaTracked });
      if (decision.quotaUnverified) {
        metering.addEvidence({ quotaUnverified: true });
      }
      permit = concurrencyPermit(decision.lease);

      prepared ??= await prepare();
      if (OPERATION_CATALOG[operation].idempotency !== 'none') {
        idempotencyKey = resolveIdempotencyKey(
          operation,
          context.idempotencyKey,
        );
      }

      const backgroundLifecycle =
        OPERATION_CATALOG[operation].idempotency === 'none'
          ? undefined
          : billBackgroundCompletion({
              requestId: context.requestId,
              receivedAt: context.receivedAt,
              evidence: metering.evidence,
              finalizer: this.finalizer,
              onCompletionSettled: () => metering.markCompletionSettled(),
              inner: permit,
            });

      // The evidence rides with the stored result (#510, ADR-0257): the
      // idempotency completion snapshots it from this request's evidence
      // and the dispatch result, so a lost finalization write or a process
      // death after completion can be recovered without another dispatch.
      const requestEvidence = metering.evidence;
      const storeMeteringEvidence =
        OPERATION_CATALOG[operation].idempotency === 'none' ||
        requestEvidence === undefined
          ? undefined
          : storeMeteringEvidenceForRequest({
              evidence: requestEvidence,
              requestId: context.requestId,
              receivedAt: context.receivedAt,
            });

      const preparedInput = prepared.input;
      const resultHooks = context.resultHooksFor?.(preparedInput);
      const result = await withStageSpan(
        'graded.dispatch',
        stageAttributes,
        async () =>
          this.orchestrator.execute({
            operation,
            input: preparedInput,
            requestId: context.requestId,
            receivedAt: context.receivedAt,
            signal: context.signal,
            onDispatchStart: () => context.markAdmission(),
            onAiServiceResultAvailable: (result) => {
              metering.markCompletionStarted();
              // Evidence now, before idempotency persistence: if storing the
              // result fails for good, the metering record must still say the
              // model ran and carry any reported usage (ADR-0256, #498).
              metering.addEvidence(dispatchResultEvidence(result));
            },
            organizationId: authenticated.organizationId,
            apiKeyId: authenticated.apiKeyId,
            environment: authenticated.environment,
            userId,
            identityMode: identity.mode,
            scopes: authenticated.scopes,
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
            ...(replay.completed === undefined
              ? {}
              : { completedReplay: replay.completed }),
            ...(backgroundLifecycle === undefined
              ? {}
              : { backgroundLifecycle }),
            ...(storeMeteringEvidence === undefined
              ? {}
              : { storeMeteringEvidence }),
            ...(resultHooks?.beforeDispatch === undefined
              ? {}
              : { beforeDispatch: resultHooks.beforeDispatch }),
            ...(resultHooks?.beforeResultStored === undefined
              ? {}
              : { beforeResultStored: resultHooks.beforeResultStored }),
            ...(resultHooks?.completionWrite === undefined
              ? {}
              : { completionWrite: resultHooks.completionWrite }),
          }),
      );
      await withStageSpan(
        'graded.result_handling',
        stageAttributes,
        async () => {
          await context.onDispatchResult?.(result);
        },
      );
      const responsePermit = permit;
      let responseCompletion: Promise<void> | undefined;
      const completeResponse: GradedPipelineCompletion = async () => {
        responseCompletion ??= this.finishRequest(
          responsePermit,
          metering,
          operation,
        );
        await responseCompletion;
      };
      context.registerResponseCompletion(completeResponse);
      releaseTransferred = true;
      return {
        ...result,
        [GRADED_PIPELINE_COMPLETION]: completeResponse,
      };
    } finally {
      try {
        prepared?.release?.();
      } finally {
        try {
          if (permit !== undefined && !releaseTransferred) {
            await this.finishRequest(permit, metering, operation);
          }
        } finally {
          context.dispose();
        }
      }
    }
  }

  private async finishRequest(
    permit: ConcurrencyPermitLifecycle,
    metering: GradedPipelineMetering,
    operation: OperationId,
  ): Promise<void> {
    await withStageSpan(
      'graded.completion',
      { 'aihub.operation': operation },
      async () => {
        try {
          await permit.requestFinished();
        } catch {
          // A failed release is retried by the limiter and cannot rewrite the response.
        }
        if (permit.isReleased()) metering.markCompletionSettled();
      },
    );
  }
}
