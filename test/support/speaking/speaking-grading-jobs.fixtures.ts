import { type AppError, internalError } from '@/common/errors/app-error';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';

import type { SpeakingV2QuestionResult } from '@/contracts/speaking/v2/question-result';
import { IDEMPOTENCY_RETENTION_MS } from '@/modules/idempotency/public/idempotency-key';
import type {
  MeteringStatus,
  StoredMeteringEvidence,
} from '@/modules/metering/public/metering-finalizer';
import { storedMeteringEvidence } from '@/modules/metering/usage-recording/application/recovery/stored-metering-evidence';
import { PrometheusMeteringTelemetryAdapter } from '@/modules/metering/usage-recording/infrastructure/prometheus-metering-telemetry.adapter';
import type {
  SpeakingAudioCleanupCandidate,
  SpeakingAudioUploadLookup,
  SpeakingAudioUploadOwner,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import type {
  SpeakingAudioAsset,
  SpeakingAudioEnvironment,
  SpeakingAudioUploadIntent,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  NewSpeakingGradingJob,
  SpeakingGradingJob,
  SpeakingGradingJobError,
  SpeakingGradingJobKeyedLookup,
  SpeakingGradingJobOwner,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import {
  SPEAKING_GRADING_JOB_EXPIRED,
  SPEAKING_GRADING_JOB_POLICY,
  speakingGradingJobOrganizationClass,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.policy';
import type {
  SpeakingGradingJobBacklog,
  SpeakingGradingJobCreationOutcome,
  SpeakingGradingJobQueuePort,
  SpeakingGradingJobRepositoryPort,
  SpeakingGradingJobWithOrganizationClass,
} from '@/modules/speaking/grading-jobs/application/speaking-grading-job.port';

import { fixtureJson } from '../fixtures/json-fixtures';

export const speakingJobMeteringTelemetry =
  new PrometheusMeteringTelemetryAdapter();

export const JOB_ID = 'sgj_01J00000000000000000000001';
export const ASSET_ID = 'aud_01J00000000000000000000001';
export const OWNER: SpeakingGradingJobOwner = {
  organizationId: 'org_test',
  endUserId: 'user_test',
  environment: 'production',
};
export const REQUEST_BODY = {
  audio_asset_id: ASSET_ID,
  part: 1,
  question_id: 'p1_hometown',
};

export function meteringEvidenceForJob(
  job: NewSpeakingGradingJob,
): StoredMeteringEvidence {
  return storedMeteringEvidence({
    attribution: {
      organizationId: job.organizationId,
      apiKeyId: job.apiKeyId,
      actorId: job.endUserId,
      operation: 'speaking.v2.question-grading',
      environment: job.environment,
    },
    requestId: job.jobId,
    billingBasis: 'response',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    totalMs: 1,
    occurredAt: job.createdAt,
    billableRequests: 1,
  });
}

export const SPEAKING_QUESTION_RESULT: SpeakingV2QuestionResult = {
  meta: {
    schema_version: '2.4',
    result_type: 'question_result',
    test_id: null,
    test_type: 'practice',
    part: 1,
    question_id: 'question-1',
    response_id: 'response-1',
    part_result_id: null,
    graded_at: '2026-11-08T12:00:00.000Z',
  },
  transcript: {
    text: '',
    stats: { word_count: 0, speaking_seconds: 0 },
    tokens: [],
  },
  scores: {
    overall: 0,
    fluency_coherence: 0,
    lexical_resource: 0,
    grammatical_range_accuracy: 0,
    pronunciation: 0,
    is_provisional: true,
  },
  overall_feedback: { overview_vi: '', details: [] },
  error_priority: [],
  criteria: {
    fluency_coherence: {
      summary: {
        reason_for_band_vi: '',
        strengths_vi: [],
        areas_for_improvement_vi: [],
      },
      diagnostics: null,
    },
    lexical_resource: {
      summary: {
        reason_for_band_vi: '',
        strengths_vi: [],
        areas_for_improvement_vi: [],
      },
      diagnostics: null,
    },
    grammatical_range_accuracy: {
      summary: {
        reason_for_band_vi: '',
        strengths_vi: [],
        areas_for_improvement_vi: [],
      },
      diagnostics: null,
    },
    pronunciation: {
      summary: {
        reason_for_band_vi: '',
        strengths_vi: [],
        areas_for_improvement_vi: [],
      },
      diagnostics: null,
    },
  },
};

export const BACKLOG_BOUNDS = {
  organizationLimit: 6,
  environmentLimit: 12,
  durationEstimateSeconds: 300,
};

function ownerKey(owner: SpeakingGradingJobOwner): string {
  return JSON.stringify([
    owner.organizationId,
    owner.endUserId,
    owner.environment,
  ]);
}

export class FakeJobRepository implements SpeakingGradingJobRepositoryPort {
  readonly jobs = new Map<string, SpeakingGradingJob>();
  readonly meteringEvidenceByJob = new Map<string, StoredMeteringEvidence>();
  readonly quotaReservations = new Set<string>();
  readonly roomChecks: number[] = [];
  /** Simulates losing the authoritative in-flight re-check under the lock. */
  refuseInFlight = false;
  refuseBacklog = false;
  backlogFailure: AppError | undefined;

  private backlog(input: NewSpeakingGradingJob): SpeakingGradingJobBacklog {
    if (this.backlogFailure !== undefined) throw this.backlogFailure;
    const jobs = [...this.jobs.values()].filter(
      (job) =>
        job.environment === input.environment &&
        (job.status === 'queued' || job.status === 'running'),
    );
    const owned = jobs.filter(
      (job) => job.organizationId === input.organizationId,
    );
    const running = owned
      .filter((job) => job.status === 'running')
      .map((job) =>
        job.leaseExpiresAt === undefined
          ? (job.dispatchStartedAt ?? job.createdAt).getTime()
          : job.leaseExpiresAt.getTime() -
            SPEAKING_GRADING_JOB_POLICY.claimLeaseMs,
      );
    return {
      organizationCount: owned.length,
      environmentCount: jobs.length,
      oldestRunningAt:
        running.length === 0 ? null : new Date(Math.min(...running)),
    };
  }

  seed(job: SpeakingGradingJob): void {
    this.jobs.set(job.jobId, job);
    if (
      job.quotaTracked &&
      (job.status === 'queued' || job.status === 'running')
    ) {
      this.quotaReservations.add(job.jobId);
    } else {
      this.quotaReservations.delete(job.jobId);
    }
  }

  async create(job: NewSpeakingGradingJob): Promise<void> {
    this.jobs.set(job.jobId, { ...job, status: 'queued' });
    if (job.quotaTracked) this.quotaReservations.add(job.jobId);
  }

  async createWithAdmission(
    input: Parameters<
      SpeakingGradingJobRepositoryPort['createWithAdmission']
    >[0],
  ): Promise<SpeakingGradingJobCreationOutcome> {
    const unexpiredSince = new Date(
      input.job.createdAt.getTime() - IDEMPOTENCY_RETENTION_MS,
    );
    const existing =
      input.job.idempotencyKey === undefined
        ? undefined
        : [...this.jobs.values()].find(
            (job) =>
              job.organizationId === input.job.organizationId &&
              job.environment === input.job.environment &&
              job.endUserId === input.job.endUserId &&
              job.idempotencyKey === input.job.idempotencyKey &&
              job.createdAt.getTime() >= unexpiredSince.getTime(),
          );
    if (existing !== undefined) {
      return { created: false, existingJobId: existing.jobId };
    }
    const earlyRefusal = input.backlogRefusal(this.backlog(input.job));
    if (earlyRefusal !== undefined) {
      const admission = await input.admit(null, true);
      if (!admission.admitted)
        return { created: false, existingJobId: input.job.jobId };
      throw earlyRefusal;
    }
    const inFlight =
      input.monthlyQuota === null
        ? 0
        : await this.countInFlight({
            organizationId: input.job.organizationId,
            environment: input.job.environment,
          });
    if (input.monthlyQuota !== null) {
      this.roomChecks.push(inFlight);
      input.hasQuotaRoom(inFlight, 0);
    }
    const admission = await input.admit(input.monthlyQuota);
    if (!admission.admitted) {
      return { created: false, existingJobId: input.job.jobId };
    }
    if (
      input.monthlyQuota !== null &&
      (this.refuseInFlight || !input.hasQuotaRoom(inFlight, 0))
    ) {
      await admission.release?.().catch(() => undefined);
      return {
        created: false,
        existingJobId: input.job.jobId,
        inFlightRefused: true,
      };
    }
    try {
      const backlog = this.backlog(input.job);
      const refusal = input.backlogRefusal(
        this.refuseBacklog
          ? { ...backlog, environmentCount: Number.MAX_SAFE_INTEGER }
          : backlog,
      );
      if (refusal !== undefined) throw refusal;
      await this.create(input.job);
    } catch (error) {
      await admission.release?.().catch(() => undefined);
      throw error;
    }
    return { created: true };
  }

  async findByIdempotencyKey(
    input: SpeakingGradingJobKeyedLookup,
  ): ReturnType<SpeakingGradingJobRepositoryPort['findByIdempotencyKey']> {
    return [...this.jobs.values()].find(
      (job) =>
        job.organizationId === input.organizationId &&
        job.environment === input.environment &&
        job.endUserId === input.endUserId &&
        job.idempotencyKey === input.idempotencyKey,
    );
  }

  async findOwned(
    owner: SpeakingGradingJobOwner,
    jobId: string,
  ): ReturnType<SpeakingGradingJobRepositoryPort['findOwned']> {
    const job = this.jobs.get(jobId);
    return job !== undefined && ownerKey(job) === ownerKey(owner)
      ? job
      : undefined;
  }

  async claim(
    input: Parameters<SpeakingGradingJobRepositoryPort['claim']>[0],
  ): Promise<SpeakingGradingJobWithOrganizationClass | undefined> {
    const job = this.jobs.get(input.jobId);
    if (job?.status !== 'queued') return undefined;
    const organizationClass = speakingGradingJobOrganizationClass(
      job.environment,
      false,
    );
    if (job.createdAt < input.expireBefore) {
      await this.fail({
        jobId: job.jobId,
        error: SPEAKING_GRADING_JOB_EXPIRED,
        completedAt: input.now,
      });
      return {
        ...job,
        status: 'failed',
        error: SPEAKING_GRADING_JOB_EXPIRED,
        completedAt: input.now,
        organizationClass,
      };
    }
    const claimed = {
      ...job,
      status: 'running' as const,
      leaseExpiresAt: input.leaseExpiresAt,
    };
    this.jobs.set(input.jobId, claimed);
    return { ...claimed, organizationClass };
  }

  async claimNext(
    input: Parameters<SpeakingGradingJobRepositoryPort['claimNext']>[0],
  ): Promise<SpeakingGradingJobWithOrganizationClass | undefined> {
    const queued = [...this.jobs.values()].filter(
      (job) => job.environment === input.environment && job.status === 'queued',
    );
    const expired = queued
      .filter((job) => job.createdAt < input.expireBefore)
      .sort(
        (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
      )
      .at(0);
    const runningCount = (organizationId: string): number =>
      [...this.jobs.values()].filter(
        (job) =>
          job.organizationId === organizationId &&
          job.environment === input.environment &&
          job.status === 'running',
      ).length;
    const candidate =
      expired ??
      queued
        .filter((job) => job.createdAt >= input.expireBefore)
        .filter((job) => runningCount(job.organizationId) < job.maxConcurrent)
        .sort(
          (left, right) =>
            runningCount(left.organizationId) -
              runningCount(right.organizationId) ||
            left.createdAt.getTime() - right.createdAt.getTime(),
        )
        .at(0);
    if (candidate === undefined) return undefined;
    return this.claim({
      jobId: candidate.jobId,
      now: input.now,
      leaseExpiresAt: input.leaseExpiresAt,
      expireBefore: input.expireBefore,
    });
  }

  async returnToQueue(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (job?.status !== 'running' || job.dispatchStartedAt !== undefined) {
      return false;
    }
    this.jobs.set(jobId, { ...job, status: 'queued' });
    return true;
  }

  async markDispatchStarted(jobId: string, now: Date): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (job?.status !== 'running' || job.dispatchStartedAt !== undefined) {
      return false;
    }
    this.jobs.set(jobId, { ...job, dispatchStartedAt: now });
    return true;
  }

  async succeed(input: {
    readonly jobId: string;
    readonly result: NonNullable<SpeakingGradingJob['result']>;
    readonly completedAt: Date;
    readonly meteringEvidence: StoredMeteringEvidence;
  }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (job?.status !== 'running') return false;
    this.jobs.set(input.jobId, {
      ...job,
      status: 'succeeded',
      result: input.result,
      completedAt: input.completedAt,
    });
    this.meteringEvidenceByJob.set(input.jobId, input.meteringEvidence);
    return true;
  }

  async recordLateMeteringEvidence(input: {
    readonly jobId: string;
    readonly meteringEvidence: StoredMeteringEvidence;
  }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (
      job?.status !== 'failed' ||
      this.meteringEvidenceByJob.has(input.jobId)
    ) {
      return false;
    }
    this.meteringEvidenceByJob.set(input.jobId, input.meteringEvidence);
    return true;
  }

  async releaseQuotaReservation(jobId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (job?.status !== 'succeeded') return false;
    return this.quotaReservations.delete(jobId);
  }

  async settleQuotaReservation(input: {
    readonly jobId: string;
    readonly organizationId: string;
    readonly settle: () => Promise<MeteringStatus | undefined>;
  }): Promise<void> {
    const status = await input.settle();
    if (status === undefined || status === 'quota_unverified') return;
    await this.releaseQuotaReservation(input.jobId);
  }

  async fail(input: {
    readonly jobId: string;
    readonly error: SpeakingGradingJobError;
    readonly completedAt: Date;
  }): Promise<boolean> {
    const job = this.jobs.get(input.jobId);
    if (
      job === undefined ||
      (job.status !== 'queued' && job.status !== 'running')
    ) {
      return false;
    }
    this.jobs.set(input.jobId, {
      ...job,
      status: 'failed',
      error: input.error,
      completedAt: input.completedAt,
    });
    this.quotaReservations.delete(input.jobId);
    return true;
  }

  async countInFlight(input: {
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<number> {
    return [...this.jobs.values()].filter(
      (job) =>
        job.organizationId === input.organizationId &&
        job.environment === input.environment &&
        this.quotaReservations.has(job.jobId),
    ).length;
  }

  async oldestQueuedCreatedAt(): Promise<
    Readonly<Record<SpeakingAudioEnvironment, Date | undefined>>
  > {
    const queued = [...this.jobs.values()]
      .filter((job) => job.status === 'queued')
      .sort(
        (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
      );
    return {
      production: queued.find((job) => job.environment === 'production')
        ?.createdAt,
      sandbox: queued.find((job) => job.environment === 'sandbox')?.createdAt,
    };
  }

  async listStaleQueued(
    input: Parameters<SpeakingGradingJobRepositoryPort['listStaleQueued']>[0],
  ): Promise<
    readonly { jobId: string; environment: SpeakingAudioEnvironment }[]
  > {
    return [...this.jobs.values()]
      .filter(
        (job) => job.status === 'queued' && job.createdAt < input.createdBefore,
      )
      .sort(
        (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
      )
      .slice(0, input.limit)
      .map(({ jobId, environment }) => ({ jobId, environment }));
  }

  async releaseExpiredLeases(
    now: Date,
  ): Promise<
    readonly { jobId: string; environment: SpeakingAudioEnvironment }[]
  > {
    const released = [];
    for (const job of this.jobs.values()) {
      if (
        job.status !== 'running' ||
        job.dispatchStartedAt !== undefined ||
        job.leaseExpiresAt === undefined ||
        job.leaseExpiresAt > now
      ) {
        continue;
      }
      this.jobs.set(job.jobId, { ...job, status: 'queued' });
      released.push({ jobId: job.jobId, environment: job.environment });
    }
    return released;
  }

  async interruptStaleDispatches(
    input: Parameters<
      SpeakingGradingJobRepositoryPort['interruptStaleDispatches']
    >[0],
  ): Promise<readonly SpeakingGradingJob[]> {
    const interrupted: SpeakingGradingJob[] = [];
    for (const job of this.jobs.values()) {
      if (
        job.status !== 'running' ||
        job.dispatchStartedAt === undefined ||
        job.dispatchStartedAt >= input.startedBefore
      ) {
        continue;
      }
      const failed = {
        ...job,
        status: 'failed' as const,
        error: input.error,
        completedAt: input.completedAt,
      };
      this.jobs.set(job.jobId, failed);
      interrupted.push(failed);
    }
    return interrupted;
  }

  async expireQueued(
    input: Parameters<SpeakingGradingJobRepositoryPort['expireQueued']>[0],
  ): Promise<readonly SpeakingGradingJobWithOrganizationClass[]> {
    const expired: SpeakingGradingJobWithOrganizationClass[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== 'queued' || job.createdAt >= input.createdBefore) {
        continue;
      }
      const failed = {
        ...job,
        status: 'failed' as const,
        error: input.error,
        completedAt: input.completedAt,
      };
      this.jobs.set(job.jobId, failed);
      expired.push({
        ...failed,
        organizationClass: speakingGradingJobOrganizationClass(
          job.environment,
          false,
        ),
      });
    }
    return expired;
  }

  async releaseSettledQuotaReservations(
    completedBefore: Date,
  ): Promise<number> {
    let released = 0;
    for (const job of this.jobs.values()) {
      if (
        job.status === 'succeeded' &&
        job.completedAt !== undefined &&
        job.completedAt < completedBefore &&
        this.quotaReservations.delete(job.jobId)
      ) {
        released += 1;
      }
    }
    return released;
  }

  async deleteCreatedBefore(createdBefore: Date): Promise<number> {
    let deleted = 0;
    for (const [jobId, job] of this.jobs) {
      if (job.createdAt < createdBefore) {
        this.jobs.delete(jobId);
        deleted += 1;
      }
    }
    return deleted;
  }

  async eraseByEndUser(
    input: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    let deleted = 0;
    for (const [jobId, job] of this.jobs) {
      if (
        job.organizationId === input.organizationId &&
        job.endUserId === input.endUserId &&
        deleted < limit
      ) {
        this.jobs.delete(jobId);
        deleted += 1;
      }
    }
    return deleted;
  }

  async countByEndUser(input: ErasureSubject): Promise<number> {
    return [...this.jobs.values()].filter(
      (job) =>
        job.organizationId === input.organizationId &&
        job.endUserId === input.endUserId,
    ).length;
  }

  async countLiveByEndUser(input: ErasureSubject): Promise<number> {
    return [...this.jobs.values()].filter(
      (job) =>
        job.organizationId === input.organizationId &&
        job.endUserId === input.endUserId &&
        (job.status === 'queued' ||
          job.status === 'running' ||
          (job.completedAt?.getTime() ?? 0) >
            Date.now() -
              SPEAKING_GRADING_JOB_POLICY.quotaReservationReleaseAfterMs),
    ).length;
  }
}

export class FakeAudioRepository implements SpeakingAudioUploadRepositoryPort {
  readonly assets = new Map<string, SpeakingAudioAsset>();
  readonly intents = new Map<string, SpeakingAudioUploadIntent>();

  seed(asset: SpeakingAudioAsset): void {
    this.assets.set(asset.assetId, asset);
  }

  /** An upload that never became an asset: still open, or rejected. */
  seedIntent(intent: SpeakingAudioUploadIntent): void {
    this.intents.set(intent.assetId, intent);
  }

  async findUpload(
    owner: SpeakingAudioUploadOwner,
  ): Promise<SpeakingAudioUploadLookup> {
    const intent = this.intents.get(owner.assetId);
    if (
      intent !== undefined &&
      intent.organizationId === owner.organizationId &&
      intent.endUserId === owner.endUserId &&
      intent.environment === owner.environment
    ) {
      return { kind: 'intent', intent };
    }
    const asset = this.assets.get(owner.assetId);
    return asset !== undefined &&
      asset.organizationId === owner.organizationId &&
      asset.endUserId === owner.endUserId &&
      asset.environment === owner.environment
      ? { kind: 'asset', asset }
      : { kind: 'missing' };
  }

  async createIntent(_intent: SpeakingAudioUploadIntent): Promise<void> {}
  async createIntentWithinCeiling(input: {
    readonly intent: SpeakingAudioUploadIntent;
    readonly decide: (holding: {
      readonly openIntents: number;
      readonly issuedInWindow: number;
      readonly storedBytes: number;
    }) =>
      | { readonly kind: 'within' }
      | { readonly kind: 'refused'; readonly refusal: AppError };
  }): Promise<ReturnType<typeof input.decide>> {
    const decision = input.decide({
      openIntents: 0,
      issuedInWindow: 0,
      storedBytes: 0,
    });
    if (decision.kind === 'within') await this.createIntent(input.intent);
    return decision;
  }
  async confirmRefreshableIntent(): Promise<boolean> {
    return false;
  }
  async removeRejectedIntent(): Promise<void> {}
  async completeIntent(): ReturnType<
    SpeakingAudioUploadRepositoryPort['completeIntent']
  > {
    return { kind: 'missing' };
  }
  async beginPublication(): ReturnType<
    SpeakingAudioUploadRepositoryPort['beginPublication']
  > {
    return 'missing';
  }
  async finalizePublication(): ReturnType<
    SpeakingAudioUploadRepositoryPort['finalizePublication']
  > {
    return undefined;
  }
  async releasePublication(): Promise<void> {}
  async listDurableCleanupCandidates(): Promise<
    readonly SpeakingAudioCleanupCandidate[]
  > {
    return [];
  }
  async claimDurableCleanupCandidate(): Promise<boolean> {
    return false;
  }
  async removeDurableCleanupCandidate(): Promise<boolean> {
    return false;
  }
}

export class FakeQueue implements SpeakingGradingJobQueuePort {
  readonly attempts: string[] = [];
  readonly enqueued: string[] = [];
  failNext = false;

  async enqueue(
    input: Parameters<SpeakingGradingJobQueuePort['enqueue']>[0],
  ): Promise<void> {
    this.attempts.push(input.jobId);
    if (this.failNext) {
      this.failNext = false;
      throw internalError('queue unavailable');
    }
    this.enqueued.push(input.jobId);
  }
}

export function speakingAsset(
  owner: SpeakingGradingJobOwner = OWNER,
  retentionExpiresAt = new Date(Date.now() + 60_000),
): SpeakingAudioAsset {
  return {
    assetId: ASSET_ID,
    organizationId: owner.organizationId,
    endUserId: owner.endUserId,
    environment: owner.environment,
    objectKey: `orgs/${owner.organizationId}/speaking/${ASSET_ID}/original`,
    contentType: 'audio/wav',
    byteSize: 200,
    acceptedAt: new Date(Date.now() - 60_000),
    retentionExpiresAt,
  };
}

export function speakingResult(): SpeakingV2QuestionResult {
  const parsed = fixtureJson(
    'ai-speaking',
    'grading-v2-question-post.200.json',
  ) as {
    readonly data: SpeakingV2QuestionResult;
  };
  const result = parsed.data;
  return {
    ...result,
    error_priority: [],
    meta: { ...result.meta, response_id: 'resp_123' },
  };
}

export function seededJob(
  status: SpeakingGradingJob['status'],
  owner: SpeakingGradingJobOwner = OWNER,
): SpeakingGradingJob {
  return {
    ...owner,
    jobId: JOB_ID,
    identityMode: 'declared_id',
    apiKeyId: 'ak_test',
    maxConcurrent: 4,
    quotaTracked: true,
    quotaUnverified: false,
    audioAssetId: ASSET_ID,
    request: { part: 1, questionId: 'p1_hometown' },
    status,
    createdAt: new Date('2026-11-08T00:00:00.000Z'),
    ...(status === 'succeeded'
      ? {
          completedAt: new Date('2026-11-08T00:01:00.000Z'),
          result: speakingResult(),
        }
      : status === 'failed'
        ? {
            completedAt: new Date('2026-11-08T00:01:00.000Z'),
            error: {
              code: 'AUDIO_UNREADABLE',
              message: 'The audio could not be read',
              retryable: false,
            },
          }
        : {}),
  };
}
