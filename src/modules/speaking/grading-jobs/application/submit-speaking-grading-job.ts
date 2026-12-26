import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import { Value } from '@sinclair/typebox/value';
import { ulid } from 'ulid';

import { internalError } from '@/common/errors/app-error';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import type { RequestContext } from '@/common/request-context/request-context';
import {
  type SpeakingGradingJobAcceptedData,
  SpeakingGradingJobAcceptedDataSchema,
  type SpeakingGradingJobSubmitRequest,
} from '@/contracts/speaking/v2/grading-job';
import { type GradedAdmissionPort } from '@/modules/gateway/admission/application/graded-admission.port';
import {
  type AdmitGradedRequestInput,
  type OperationSuspensionPort,
  type OperationSuspensionRefusalRecorder,
  admitGradedRequest,
  gradedAdmissionPolicy,
  gradedAdmissionRefusal,
  hasNoProductionAccess,
  productionAccessRequired,
  requireOperationEnabled,
} from '@/modules/gateway/public/graded-pipeline';
import {
  type SandboxDispatchBudgetPort,
  sandboxBudgetUnavailable,
} from '@/modules/gateway/public/sandbox-dispatch-budget';
import {
  type IdempotencyExecution,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  SPEAKING_GRADING_JOB_CREATE_OPERATION,
  createIdempotencyFingerprint,
  resolveIdempotencyKey,
} from '@/modules/idempotency/public/idempotency-operation';
import type { AuthenticatedApiKey } from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import type {
  SpeakingAudioUploadOwner,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import {
  hasLiveSpeakingAudioAsset,
  speakingAudioAssetNotFound,
} from '@/modules/speaking/audio/application/speaking-recording-access';
import { speakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  type NewSpeakingGradingJob,
  type SpeakingGradingJobOwner,
  type SpeakingGradingJobRequest,
} from './speaking-grading-job';
import {
  type SpeakingGradingJobBacklogBounds,
  hasSpeakingQuotaRoom,
  speakingGradingJobBacklogRefusal,
} from './speaking-grading-job.policy';
import type {
  SpeakingGradingJobQueuePort,
  SpeakingGradingJobRepositoryPort,
} from './speaking-grading-job.port';

export interface SubmitSpeakingGradingJobInput {
  readonly context: RequestContext;
  readonly authenticated: AuthenticatedApiKey;
  readonly request: SpeakingGradingJobSubmitRequest;
  readonly idempotencyKey?: string | readonly string[];
}

function ownerFromContext(context: RequestContext): SpeakingGradingJobOwner {
  if (
    context.organizationId === undefined ||
    context.userId === undefined ||
    context.apiKeyId === undefined
  ) {
    throw internalError('Speaking grading job identity is unavailable');
  }
  return {
    organizationId: context.organizationId,
    endUserId: context.userId,
    environment: speakingAudioEnvironment(context.environment),
  };
}

function questionRequest(
  request: SpeakingGradingJobSubmitRequest,
): SpeakingGradingJobRequest {
  return {
    part: request.part,
    questionId: request.question_id,
    ...(request.prompt_text === undefined
      ? {}
      : { promptText: request.prompt_text }),
    ...(request.test_type === undefined ? {} : { testType: request.test_type }),
    ...(request.test_code === undefined ? {} : { testCode: request.test_code }),
    ...(request.part_result_id === undefined
      ? {}
      : { partResultId: request.part_result_id }),
  };
}

export class SubmitSpeakingGradingJob {
  constructor(
    private readonly repository: Pick<
      SpeakingGradingJobRepositoryPort,
      'createWithAdmission'
    >,
    private readonly queue: SpeakingGradingJobQueuePort,
    private readonly audio: SpeakingAudioUploadRepositoryPort,
    private readonly admission: GradedAdmissionPort,
    private readonly sandboxBudget: SandboxDispatchBudgetPort,
    private readonly idempotency: IdempotencyServicePort,
    private readonly operationSuspension: OperationSuspensionPort,
    private readonly recordSuspensionRefusal: OperationSuspensionRefusalRecorder,
    private readonly backlogBounds: SpeakingGradingJobBacklogBounds,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(
    input: SubmitSpeakingGradingJobInput,
  ): Promise<IdempotencyExecution<SpeakingGradingJobAcceptedData>> {
    const { context, authenticated, request } = input;
    const owner = ownerFromContext(context);
    const identityMode = context.identityMode;
    if (identityMode === undefined) {
      throw internalError('Speaking grading job identity mode is unavailable');
    }
    if (
      owner.organizationId !== authenticated.organizationId ||
      context.apiKeyId !== authenticated.apiKeyId
    ) {
      throw internalError('Speaking grading job identity is inconsistent');
    }
    // A zero Production quota means no Production access (ADR-0271): refuse
    // new work before admission, reservation or queue, from the stored quota
    // alone. An already-accepted job keeps running, and a confirmed completed
    // replay is still served (ADR-0260), so the refusal sits in the work
    // callback, past the replay path.
    const noProductionAccess = hasNoProductionAccess({
      environment: owner.environment,
      monthlyRequestQuota: authenticated.monthlyRequestQuota,
    });
    await requireOperationEnabled(
      this.operationSuspension,
      'speaking.v2.question-grading',
      owner.environment,
      this.recordSuspensionRefusal,
    );
    const idempotencyKey = resolveIdempotencyKey(
      SPEAKING_GRADING_JOB_CREATE_OPERATION,
      input.idempotencyKey,
    );
    const admissionInput: AdmitGradedRequestInput = {
      apiKeyId: authenticated.apiKeyId,
      rateLimitRpm: authenticated.rateLimitRpm,
      ...(authenticated.sandboxRateLimitRpm === undefined
        ? {}
        : { sandboxRateLimitRpm: authenticated.sandboxRateLimitRpm }),
      organizationId: owner.organizationId,
      requestId: context.requestId,
      operation: 'speaking.v2.question-grading',
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(idempotencyKey === undefined
        ? {}
        : {
            idempotencyFingerprint: createIdempotencyFingerprint({
              organizationId: owner.organizationId,
              operation: SPEAKING_GRADING_JOB_CREATE_OPERATION,
              environment: owner.environment,
              actorId: owner.endUserId,
              requestBody: request,
            }),
          }),
      environment: owner.environment,
      monthlyRequestQuota: authenticated.monthlyRequestQuota,
      hardStopOnQuota: authenticated.hardStopOnQuota,
    };
    return await this.idempotency.execute<SpeakingGradingJobAcceptedData>(
      {
        organizationId: owner.organizationId,
        operation: SPEAKING_GRADING_JOB_CREATE_OPERATION,
        environment: owner.environment,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        actorId: owner.endUserId,
        requestBody: request,
        requestId: context.requestId,
        timeoutMs: context.operationTimeoutMs,
        responseStatus: 202,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
        beforeDuplicate: async () => {
          await this.admitRepeat(admissionInput, owner.organizationId);
        },
      },
      async () => {
        if (noProductionAccess) {
          throw productionAccessRequired();
        }
        return this.submit(
          owner,
          authenticated,
          request,
          admissionInput,
          identityMode,
          idempotencyKey,
        );
      },
      (value) => Value.Parse(SpeakingGradingJobAcceptedDataSchema, value),
    );
  }

  /**
   * Applies rate-limit and retry-budget admission without the monthly quota:
   * a replay or an asset probe never grades, so it must not consume quota,
   * but it still answers through the same rate limit as first attempts.
   */
  private async admitRepeat(
    admissionInput: AdmitGradedRequestInput,
    organizationId: string,
  ): Promise<void> {
    const decision = await admitGradedRequest(this.admission, {
      ...admissionInput,
      monthlyRequestQuota: null,
    });
    if (decision.stage === 'rate_limit') recordRejected('rate_limit');
    if (decision.stage !== 'admitted') {
      throw gradedAdmissionRefusal(decision, organizationId, this.now);
    }
  }

  private async submit(
    owner: SpeakingGradingJobOwner,
    authenticated: AuthenticatedApiKey,
    request: SpeakingGradingJobSubmitRequest,
    admissionInput: AdmitGradedRequestInput,
    identityMode: NonNullable<RequestContext['identityMode']>,
    idempotencyKey?: string,
  ): Promise<SpeakingGradingJobAcceptedData> {
    const now = this.now();
    const assetOwner: SpeakingAudioUploadOwner = {
      ...owner,
      assetId: request.audio_asset_id,
    };
    if (!(await hasLiveSpeakingAudioAsset(this.audio, assetOwner, this.now))) {
      // The probe consumed no admission yet: charge the rate limit and the
      // Organization retry budget before answering NOT_FOUND, or a caller
      // could poll for foreign asset ids without ever being limited.
      await this.admitRepeat(admissionInput, owner.organizationId);
      throw speakingAudioAssetNotFound();
    }

    const environment = owner.environment;
    const quota = authenticated.monthlyRequestQuota;
    const quotaTracked = gradedAdmissionPolicy(admissionInput).quotaTracked;
    const jobId = `sgj_${ulid()}`;
    // Admission runs before the repository's short insert transaction, after
    // this object is captured, so the flag reaches the insert through a getter.
    let quotaUnverified = false;
    const job: NewSpeakingGradingJob = {
      jobId,
      organizationId: owner.organizationId,
      endUserId: owner.endUserId,
      environment,
      identityMode,
      apiKeyId: authenticated.apiKeyId,
      maxConcurrent: authenticated.maxConcurrent,
      quotaTracked,
      get quotaUnverified() {
        return quotaUnverified;
      },
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      audioAssetId: request.audio_asset_id,
      request: questionRequest(request),
      createdAt: now,
    };
    let decision: Awaited<ReturnType<typeof admitGradedRequest>> | undefined;
    const admission = await this.repository.createWithAdmission({
      job,
      backlogRefusal: (backlog) =>
        speakingGradingJobBacklogRefusal(
          backlog,
          this.backlogBounds,
          this.now(),
        ),
      monthlyQuota: environment === AIHUB_ENVIRONMENT.sandbox ? null : quota,
      hasQuotaRoom: (inFlight, monthlyUsage) =>
        hasSpeakingQuotaRoom(inFlight, quota ?? 0, monthlyUsage),
      admit: async (monthlyRequestQuota, repeatOnly) => {
        const admissionDecision = await admitGradedRequest(this.admission, {
          ...admissionInput,
          monthlyRequestQuota,
        });
        decision = admissionDecision;
        if (admissionDecision.stage !== 'admitted') {
          if (admissionDecision.stage === 'rate_limit') {
            recordRejected('rate_limit');
          }
          if (admissionDecision.stage === 'quota') recordRejected('quota');
          return { admitted: false };
        }
        quotaUnverified = admissionDecision.quotaUnverified === true;

        if (repeatOnly === true || environment !== AIHUB_ENVIRONMENT.sandbox)
          return { admitted: true };
        let reserved: boolean;
        try {
          reserved = await this.sandboxBudget.reserve({
            organizationId: owner.organizationId,
            requestId: jobId,
          });
        } catch (cause) {
          throw sandboxBudgetUnavailable(cause);
        }
        if (!reserved) {
          recordRejected('quota');
          decision = { stage: 'quota', quota: 0 };
          return { admitted: false };
        }
        // The repository gives this back on every path where the job row does
        // not commit, including a rollback after the callback returned.
        return {
          admitted: true,
          release: async () =>
            this.sandboxBudget
              .release(owner.organizationId, jobId)
              .catch(() => undefined),
        };
      },
    });

    if (!admission.created) {
      if (admission.existingJobId !== jobId) {
        return { job_id: admission.existingJobId, status: 'queued' };
      }
      if (admission.inFlightRefused === true) {
        throw gradedAdmissionRefusal(
          { stage: 'quota', quota: 0 },
          owner.organizationId,
          this.now,
        );
      }
      if (decision === undefined || decision.stage === 'admitted') {
        throw internalError('Speaking grading job admission is unavailable');
      }
      throw gradedAdmissionRefusal(decision, owner.organizationId, this.now);
    }
    await this.queue.enqueue({ jobId, environment }).catch(() => undefined);
    return { job_id: jobId, status: 'queued' };
  }
}
