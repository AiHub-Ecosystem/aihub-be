import type { SpeakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  SpeakingGradingJobMetricsPort,
  SpeakingGradingJobWithOrganizationClass,
} from './speaking-grading-job.port';

type Metrics = SpeakingGradingJobMetricsPort | undefined;

function recordSafely(record: () => void): void {
  try {
    record();
  } catch {
    // Metrics cannot interrupt job processing or recovery.
  }
}

export function recordSpeakingGradingJobQueueWait(
  metrics: Metrics,
  job: SpeakingGradingJobWithOrganizationClass,
  claimedAt: Date,
): void {
  recordSafely(() =>
    metrics?.recordQueueWait({
      environment: job.environment,
      organizationClass: job.organizationClass,
      seconds:
        Math.max(0, claimedAt.getTime() - job.createdAt.getTime()) / 1_000,
    }),
  );
}

export function recordSpeakingGradingJobDuration(
  metrics: Metrics,
  environment: SpeakingAudioEnvironment,
  claimedAt: Date,
  settledAt: Date,
): void {
  recordSafely(() =>
    metrics?.recordDuration({
      environment,
      seconds: Math.max(0, settledAt.getTime() - claimedAt.getTime()) / 1_000,
    }),
  );
}

export function recordSpeakingGradingJobExpired(
  metrics: Metrics,
  job: SpeakingGradingJobWithOrganizationClass,
  count = 1,
): void {
  recordSafely(() =>
    metrics?.recordExpired({
      environment: job.environment,
      organizationClass: job.organizationClass,
      count,
    }),
  );
}

export function recordSpeakingGradingJobPermitRefusal(
  metrics: Metrics,
  environment: SpeakingAudioEnvironment,
): void {
  recordSafely(() => metrics?.recordPermitRefusal({ environment }));
}
