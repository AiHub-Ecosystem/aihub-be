import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import {
  invalidDeclaredUserId,
  isEndUserId,
} from '@/common/security/end-user-id';
import type {
  ConcurrencyLease,
  ConcurrencyLimiterPort,
} from '@/modules/gateway/admission/application/concurrency-limiter.port';
import type { GradedAdmissionPort } from '@/modules/gateway/admission/application/graded-admission.port';
import type {
  OperationEnvironment,
  OperationSuspensionPort,
  OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/admission/application/operation-suspension.port';
import { requireOperationEnabled } from '@/modules/gateway/admission/application/require-operation-enabled';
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
import {
  type AdmitGradedRequestInput,
  admitGradedRequest,
  gradedAdmissionPolicy,
  gradedAdmissionRefusal,
} from './admit-graded-request';
import { findCompletedWritingReplay } from './completed-writing-replay';
import { dispatchResultEvidence } from './dispatch-result-evidence';
import {
  GRADED_PIPELINE_COMPLETION,
  type GradedPipelineContext,
  type GradedPipelineDispatchResult,
  type GradedPipelineEnginePort,
  type GradedPipelineMetering,
  type PreparedGradedInput,
} from './graded-pipeline.port';
import type { GradingOrchestratorPort } from './grading-orchestrator.port';
import type { OutstandingQuotaReservationsPort } from './outstanding-quota-reservations';

const OPERATION_ALWAYS_ENABLED: OperationSuspensionPort = {
  isSuspended: async () => false,
};
const IGNORE_SUSPENSION_REFUSAL: OperationSuspensionRefusalRecorder = () => {};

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
    private readonly admission: GradedAdmissionPort,
    private readonly concurrencyLimiter: ConcurrencyLimiterPort,
    private readonly idempotency: IdempotencyServicePort,
    private readonly reservations: OutstandingQuotaReservationsPort,
    private readonly operationSuspension: OperationSuspensionPort = OPERATION_ALWAYS_ENABLED,
    private readonly recordSuspensionRefusal: OperationSuspensionRefusalRecorder = IGNORE_SUSPENSION_REFUSAL,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute<K extends OperationId>(
    context: GradedPipelineContext<K>,
  ): Promise<GradedPipelineDispatchResult<ResponseFor<K>>> {
    const { operation, authenticated, identity, metering } = context;
    let prepared: PreparedGradedInput<RequestFor<K>> | undefined;
    let permit: ConcurrencyPermitLifecycle | undefined;
    let idempotencyKey: string | undefined;
    let completedReplay: Awaited<
      ReturnType<typeof findCompletedWritingReplay>
    > = undefined;
    let releaseTransferred = false;

    try {
      const userId = identity.userId;
      if (userId.trim().length === 0) {
        throw userIdentityRequired();
      }
      if (!isEndUserId(userId)) {
        throw invalidDeclaredUserId();
      }
      const requestEnvironment: OperationEnvironment =
        authenticated.environment === 'sandbox' ? 'sandbox' : 'production';
      if (OPERATION_CATALOG[operation].meteringMode === 'model') {
        await requireOperationEnabled(
          this.operationSuspension,
          operation,
          requestEnvironment,
          this.recordSuspensionRefusal,
        );
      }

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
      // Quota held by accepted work that is not metered yet (async jobs) is
      // already spoken for; an unreadable count admits as quota-unverified.
      let reservationsUnverified = false;
      let reserved = 0;
      if (policy.quota !== null) {
        try {
          reserved = await this.reservations.count({
            organizationId: authenticated.organizationId,
            environment: requestedInput.environment,
          });
        } catch {
          reservationsUnverified = true;
        }
      }
      const admissionInput: AdmitGradedRequestInput = {
        ...requestedInput,
        monthlyRequestQuota:
          policy.quota === null ? null : Math.max(0, policy.quota - reserved),
      };
      metering.setDimensions({
        operation,
        identityMode: identity.mode,
        retryBudget: policy.retryBudget,
      });

      const decision = await admitGradedRequest(this.admission, admissionInput);
      context.onRateLimitStanding?.(decision.rate);
      if (decision.stage === 'rate_limit') {
        context.markAdmission();
        recordRejected('rate_limit');
        throw gradedAdmissionRefusal(
          decision,
          authenticated.organizationId,
          () => this.now(),
        );
      }
      if (decision.stage === 'retry_budget') {
        context.markAdmission();
        throw gradedAdmissionRefusal(
          decision,
          authenticated.organizationId,
          () => this.now(),
        );
      }

      metering.addEvidence({ quotaTracked: policy.quotaTracked });
      if (decision.stage === 'quota') {
        try {
          prepared = await context.prepareInput(context.signal);
          completedReplay = await findCompletedWritingReplay(this.idempotency, {
            organizationId: authenticated.organizationId,
            operation,
            environment: requestEnvironment,
            idempotencyKey: admissionInput.idempotencyKey,
            actorId: userId,
            requestBody: prepared.input,
          });
        } catch {
          // A quota bypass requires a valid body and a confirmed stored replay.
        }
        if (completedReplay === undefined) {
          context.markAdmission();
          recordRejected('quota');
          throw gradedAdmissionRefusal(
            decision,
            authenticated.organizationId,
            () => this.now(),
          );
        }
      } else if (decision.quotaUnverified || reservationsUnverified) {
        metering.addEvidence({ quotaUnverified: true });
      }

      const concurrency = await this.concurrencyLimiter.acquire({
        organizationId: authenticated.organizationId,
        maxConcurrent: authenticated.maxConcurrent,
        requestId: context.requestId,
        environment: authenticated.environment,
      });
      if (!concurrency.allowed) {
        recordRejected('concurrency');
        throw concurrencyLimited(concurrency.retryAfterMs);
      }
      permit = concurrencyPermit(concurrency.lease);

      prepared ??= await context.prepareInput(context.signal);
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

      const resultHooks = context.resultHooksFor?.(prepared.input);
      const result = await this.orchestrator.execute({
        operation,
        input: prepared.input,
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
        ...(completedReplay === undefined ? {} : { completedReplay }),
        ...(backgroundLifecycle === undefined ? {} : { backgroundLifecycle }),
        ...(storeMeteringEvidence === undefined
          ? {}
          : { storeMeteringEvidence }),
        ...(resultHooks?.beforeResultStored === undefined
          ? {}
          : { beforeResultStored: resultHooks.beforeResultStored }),
        ...(resultHooks?.completionWrite === undefined
          ? {}
          : { completionWrite: resultHooks.completionWrite }),
      });
      await context.onDispatchResult?.(result);
      const responsePermit = permit;
      releaseTransferred = true;
      return {
        ...result,
        [GRADED_PIPELINE_COMPLETION]: async () => {
          await this.finishRequest(responsePermit, metering);
        },
      };
    } finally {
      try {
        prepared?.release?.();
      } finally {
        try {
          if (permit !== undefined && !releaseTransferred) {
            await this.finishRequest(permit, metering);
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
  ): Promise<void> {
    try {
      await permit.requestFinished();
    } catch {
      // A failed release is retried by the limiter and cannot rewrite the response.
    }
    if (permit.isReleased()) metering.markCompletionSettled();
  }
}
