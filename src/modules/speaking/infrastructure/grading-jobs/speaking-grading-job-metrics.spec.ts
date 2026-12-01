import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  SpeakingGradingJobQueueAgeRegistrar,
  recordSpeakingGradingJobOutcome,
} from './speaking-grading-job-metrics';

describe('Speaking grading job metrics', () => {
  it('refreshes both queue ages and clears the series when the store fails', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(600_000);
    const read = jest.fn(
      async (): Promise<{
        production: Date | undefined;
        sandbox: Date | undefined;
      }> => ({
        production: new Date(0),
        sandbox: undefined,
      }),
    );
    const registrar = new SpeakingGradingJobQueueAgeRegistrar({
      oldestQueuedCreatedAt: read,
    });
    registrar.onModuleInit();

    const queueSamples = async (): Promise<string[]> =>
      (await getMetrics())
        .split('\n')
        .filter((line) =>
          line.startsWith(
            'aihub_speaking_grading_job_oldest_queued_age_seconds{',
          ),
        );
    try {
      expect(await queueSamples()).toEqual([
        'aihub_speaking_grading_job_oldest_queued_age_seconds{queue_environment="production"} 600',
        'aihub_speaking_grading_job_oldest_queued_age_seconds{queue_environment="sandbox"} 0',
      ]);
      read.mockRejectedValueOnce(new Error('store unavailable'));
      expect(await queueSamples()).toEqual([]);
      read.mockResolvedValueOnce({ production: undefined, sandbox: undefined });
      expect(await queueSamples()).toEqual([
        'aihub_speaking_grading_job_oldest_queued_age_seconds{queue_environment="production"} 0',
        'aihub_speaking_grading_job_oldest_queued_age_seconds{queue_environment="sandbox"} 0',
      ]);
    } finally {
      registrar.onModuleDestroy();
      now.mockRestore();
    }
  });

  it('exports bounded committed job outcomes', async () => {
    expect(await getMetrics()).toContain(
      'aihub_speaking_grading_job_outcomes_total{outcome="failed"} 0\n',
    );
    recordSpeakingGradingJobOutcome('succeeded', 1);
    recordSpeakingGradingJobOutcome('failed', 2);

    const metrics = await getMetrics();
    expect(metrics).toContain(
      'aihub_speaking_grading_job_outcomes_total{outcome="succeeded"} 1\n',
    );
    expect(metrics).toContain(
      'aihub_speaking_grading_job_outcomes_total{outcome="failed"} 2\n',
    );
  });
});
