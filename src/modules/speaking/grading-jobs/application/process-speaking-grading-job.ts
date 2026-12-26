import { randomUUID } from 'node:crypto';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';

import { AppError } from '@/common/errors/app-error';
import type { SpeakingAudio } from '@/contracts/speaking/grading';
import {
  type OperationSuspensionPort,
  OperationSuspensionRefusalError,
  type OperationSuspensionRefusalRecorder,
  requireOperationEnabled,
} from '@/modules/gateway/public/graded-pipeline';
import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  AUDIO_ASSET_EXPIRED,
  type ProcessSpeakingGradingJobDependencies,
  QUESTION_GRADING,
  dispatchSpeakingGradingJob,
  failSpeakingJobBeforeDispatch,
  returnSpeakingJobToQueue,
} from './dispatch-speaking-grading-job';
import type { SpeakingGradingJob } from './speaking-grading-job';
import { jobError } from './speaking-grading-job-errors';
import {
  recordSpeakingGradingJobExpired,
  recordSpeakingGradingJobPermitRefusal,
  recordSpeakingGradingJobQueueWait,
} from './speaking-grading-job-metric-recorder';
import { SPEAKING_GRADING_JOB_POLICY } from './speaking-grading-job.policy';
import { observeSpeakingGradingJobOutcome } from './speaking-grading-job.port';

export type { ProcessSpeakingGradingJobDependencies };

const OPERATION_ALWAYS_ENABLED: OperationSuspensionPort = {
  isSuspended: async () => false,
};
const IGNORE_SUSPENSION_REFUSAL: OperationSuspensionRefusalRecorder = () => {};

/** Claims once, holds the Organization permit through dispatch and settlement, and never retries a marked call. */
export class ProcessSpeakingGradingJob {
  private readonly now: () => Date;

  constructor(
    private readonly dependencies: ProcessSpeakingGradingJobDependencies,
  ) {
    this.now = dependencies.now ?? (() => new Date());
  }

  async execute(input: {
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<void> {
    const now = this.now();
    const job = await this.dependencies.repository.claimNext({
      environment: input.environment,
      now,
      leaseExpiresAt: new Date(
        now.getTime() + SPEAKING_GRADING_JOB_POLICY.claimLeaseMs,
      ),
      // The queue deadline is enforced atomically at claim: an outage that
      // replays queued BullMQ wake-ups cannot dispatch and bill expired jobs
      // before the sweep settles them.
      expireBefore: new Date(
        now.getTime() - SPEAKING_GRADING_JOB_POLICY.queueExpiryMs,
      ),
    });
    if (job === undefined) return;

    if (job.status === 'failed' && job.error?.code === 'JOB_EXPIRED') {
      recordSpeakingGradingJobExpired(this.dependencies.recordMetrics, job);
      observeSpeakingGradingJobOutcome(
        this.dependencies.recordOutcome,
        'failed',
      );
      if (job.environment === AIHUB_ENVIRONMENT.sandbox) {
        await this.dependencies.sandboxBudget
          .release(job.organizationId, job.jobId)
          .catch(() => undefined);
      }
      return;
    }

    const permit = await this.dependencies.concurrencyLimiter.acquire({
      organizationId: job.organizationId,
      maxConcurrent: job.maxConcurrent,
      requestId: job.jobId,
      // A recovered claim can overlap this worker before the dispatch CAS.
      executionId: randomUUID(),
      environment: job.environment,
    });
    if (!permit.allowed) {
      recordSpeakingGradingJobPermitRefusal(
        this.dependencies.recordMetrics,
        job.environment,
      );
      // Returning the claim keeps it out of its Organization's running count,
      // so another worker can take it as soon as capacity frees. No wake-up is
      // enqueued: the 60 s sweep does that, so this cannot become a hot retry.
      await this.dependencies.repository.returnToQueue(job.jobId);
      return;
    }

    recordSpeakingGradingJobQueueWait(
      this.dependencies.recordMetrics,
      job,
      now,
    );

    try {
      await this.processClaimed(job, now);
    } finally {
      await permit.lease.release().catch(() => undefined);
    }
  }

  private async processClaimed(
    job: SpeakingGradingJob,
    claimedAt: Date,
  ): Promise<void> {
    try {
      const operationSuspension =
        this.dependencies.operationSuspension ?? OPERATION_ALWAYS_ENABLED;
      const recordSuspensionRefusal =
        this.dependencies.recordSuspensionRefusal ?? IGNORE_SUSPENSION_REFUSAL;
      await requireOperationEnabled(
        operationSuspension,
        QUESTION_GRADING,
        job.environment,
        recordSuspensionRefusal,
      );
    } catch (error) {
      if (error instanceof OperationSuspensionRefusalError) {
        await returnSpeakingJobToQueue(this.dependencies, job);
        return;
      }
      throw error;
    }
    const lookup = await this.dependencies.audioRepository.findUpload({
      assetId: job.audioAssetId,
      organizationId: job.organizationId,
      endUserId: job.endUserId,
      environment: job.environment,
    });
    const asset = lookup.kind === 'asset' ? lookup.asset : undefined;
    if (
      asset === undefined ||
      asset.retentionExpiresAt.getTime() <= this.now().getTime()
    ) {
      await failSpeakingJobBeforeDispatch(
        this.dependencies,
        this.now,
        job,
        AUDIO_ASSET_EXPIRED,
        claimedAt,
      );
      return;
    }

    let audio: SpeakingAudio;
    try {
      audio = await this.dependencies.audioStorage.readObject({
        environment: asset.environment,
        objectKey: asset.objectKey,
        contentType: asset.contentType,
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') {
        await failSpeakingJobBeforeDispatch(
          this.dependencies,
          this.now,
          job,
          AUDIO_ASSET_EXPIRED,
          claimedAt,
        );
        return;
      }
      if (error instanceof AppError && error.code === 'PAYLOAD_TOO_LARGE') {
        await failSpeakingJobBeforeDispatch(
          this.dependencies,
          this.now,
          job,
          jobError(error),
          claimedAt,
        );
        return;
      }
      throw error;
    }

    await dispatchSpeakingGradingJob(
      this.dependencies,
      this.now,
      job,
      audio,
      asset.retentionExpiresAt,
      claimedAt,
    );
  }
}
