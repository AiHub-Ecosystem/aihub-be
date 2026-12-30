import { getMetrics } from '@/common/observability/metrics/metrics';
import {
  SpeakingGradingJobQueueAgeRegistrar,
  recordSpeakingGradingJobMetrics,
  recordSpeakingGradingJobOutcome,
  recordSpeakingGradingJobSweepPass,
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

  it('exports sweep outcomes, fixed failed steps, last success, and never-succeeded state', async () => {
    recordSpeakingGradingJobSweepPass('partial_failure', ['staleQueued']);
    recordSpeakingGradingJobSweepPass('rejected');
    recordSpeakingGradingJobSweepPass('success');

    const metrics = await getMetrics();
    expect(metrics).toMatch(
      /aihub_speaking_grading_job_sweep_passes_total\{outcome="partial_failure"\} [1-9]\d*/,
    );
    expect(metrics).toMatch(
      /aihub_speaking_grading_job_sweep_passes_total\{outcome="rejected"\} [1-9]\d*/,
    );
    expect(metrics).toMatch(
      /aihub_speaking_grading_job_sweep_failed_steps_total\{step="staleQueued"\} [1-9]\d*/,
    );
    expect(metrics).toMatch(
      /aihub_speaking_grading_job_sweep_last_success_timestamp_seconds [1-9]\d*(?:\.\d+)?/,
    );
    expect(metrics).toContain(
      'aihub_speaking_grading_job_sweep_never_succeeded 0',
    );
    expect(metrics).toContain(
      'aihub_speaking_grading_job_sweep_max_age_seconds 90',
    );
  });

  it('exports queue wait, duration, expiry and permit refusal with bounded labels', async () => {
    const initial = await getMetrics();
    expect(initial).toContain(
      '# TYPE aihub_speaking_grading_job_queue_wait_seconds histogram\n',
    );
    expect(initial).toContain(
      '# TYPE aihub_speaking_grading_job_duration_seconds histogram\n',
    );
    expect(initial).toContain(
      '# TYPE aihub_speaking_grading_job_expired_total counter\n',
    );
    expect(initial).toContain(
      '# TYPE aihub_speaking_grading_job_permit_refusals_total counter\n',
    );
    for (const environment of ['production', 'sandbox']) {
      expect(initial).toContain(
        `aihub_speaking_grading_job_permit_refusals_total{queue_environment="${environment}"} 0\n`,
      );
      for (const organizationClass of [
        'self_serve',
        'provisioned',
        'sandbox',
      ]) {
        expect(initial).toContain(
          `aihub_speaking_grading_job_expired_total{queue_environment="${environment}",organization_class="${organizationClass}"} 0\n`,
        );
      }
    }

    recordSpeakingGradingJobMetrics.recordQueueWait({
      environment: 'production',
      organizationClass: 'self_serve',
      seconds: 12,
    });
    recordSpeakingGradingJobMetrics.recordDuration({
      environment: 'production',
      seconds: 30,
    });
    recordSpeakingGradingJobMetrics.recordExpired({
      environment: 'production',
      organizationClass: 'self_serve',
      count: 2,
    });
    recordSpeakingGradingJobMetrics.recordPermitRefusal({
      environment: 'sandbox',
    });

    const metrics = await getMetrics();
    expect(metrics).toContain(
      'aihub_speaking_grading_job_queue_wait_seconds_count{queue_environment="production",organization_class="self_serve"} 1\n',
    );
    expect(metrics).toContain(
      'aihub_speaking_grading_job_duration_seconds_count{queue_environment="production"} 1\n',
    );
    expect(metrics).toContain(
      'aihub_speaking_grading_job_expired_total{queue_environment="production",organization_class="self_serve"} 2\n',
    );
    expect(metrics).toContain(
      'aihub_speaking_grading_job_permit_refusals_total{queue_environment="sandbox"} 1\n',
    );
  });
});
