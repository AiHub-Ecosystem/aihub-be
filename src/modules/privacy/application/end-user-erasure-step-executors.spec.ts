import { LONGEST_ROUTE_DEADLINE_MS } from '@/common/http/transport/server-timeouts';
import { erasureStepFixture } from '../../../../test/support/privacy/end-user-erasure-step-fixture';

import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import {
  ERASURE_STEP_GATES,
  endUserErasureStepExecutors,
} from './end-user-erasure-step-executors';
import type { StepClaim } from './end-user-erasure.port';

const claim = (name: ErasureStepName): StepClaim => ({
  operationId: 'eue_1',
  environment: 'production',
  stepName: name,
  claimToken: '1',
  subject: { organizationId: 'org_acme', endUserId: 'learner-1' },
  fenceStartedAt: new Date('2026-12-15T12:00:00Z'),
  cursor: undefined,
  attempts: 1,
});

describe('endUserErasureStepExecutors', () => {
  it('keeps drain pending while an idempotency row remains', async () => {
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        pendingIdempotency: async () => 1,
        databaseNow: async () => new Date('2026-12-15T12:10:00Z'),
      }),
    );

    await expect(executors['drain']?.(claim('drain'))).resolves.toMatchObject({
      kind: 'progress',
      evidence: { pending: 1 },
    });
  });

  it('holds drain until the longest route deadline has passed', async () => {
    const executors = endUserErasureStepExecutors(erasureStepFixture());

    await expect(executors['drain']?.(claim('drain'))).resolves.toEqual({
      kind: 'held',
      notBefore: new Date(
        new Date('2026-12-15T12:00:00Z').getTime() + LONGEST_ROUTE_DEADLINE_MS,
      ),
    });
  });

  it('holds logs until the 30-day retention bound has passed', async () => {
    const executors = endUserErasureStepExecutors(erasureStepFixture());

    await expect(executors['logs']?.(claim('logs'))).resolves.toEqual({
      kind: 'held',
    });
  });

  it('keeps a store step runnable after a full batch even with nothing pending', async () => {
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        writingChartUploads: {
          eraseBatch: async () => ({ erased: 2, pending: 0 }),
        },
      }),
      { batchSize: 2 },
    );

    await expect(
      executors['writing_chart_uploads']?.(claim('writing_chart_uploads')),
    ).resolves.toMatchObject({ kind: 'progress' });
  });

  it('completes a store step once a short batch has nothing pending', async () => {
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        writingChartUploads: {
          eraseBatch: async () => ({ erased: 1, pending: 0 }),
        },
      }),
      { batchSize: 2 },
    );

    await expect(
      executors['writing_chart_uploads']?.(claim('writing_chart_uploads')),
    ).resolves.toMatchObject({ kind: 'completed' });
  });

  it.each([
    {
      page: { upstreams: [true], truncated: false },
      label: 'a Dev assignment',
    },
    {
      page: { upstreams: [false], truncated: true },
      label: 'a truncated page',
    },
  ])('calls the Dev provider for $label', async ({ page }) => {
    const calls: boolean[] = [];
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        practiceUpstreams: async () => page,
        writingProvider: async ({ useDev }) => {
          calls.push(useDev);
          return { kind: 'completed', evidence: {} };
        },
      }),
    );

    await executors['writing_dev_provider']?.(claim('writing_dev_provider'));
    expect(calls).toEqual([true]);
  });

  it('holds usage while a Speaking job is live and never erases it', async () => {
    const erased: string[] = [];
    const anonymized: string[] = [];
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        speakingGradingJobs: {
          eraseBatch: async () => {
            erased.push('job');
            return { erased: 0, pending: 0 };
          },
        },
        liveSpeakingJobs: async () => 1,
        usageRecords: {
          eraseBatch: async () => {
            anonymized.push('actor');
            return { erased: 0, pending: 0 };
          },
        },
      }),
    );

    await expect(
      executors['usage_records']?.(claim('usage_records')),
    ).resolves.toMatchObject({
      kind: 'held',
    });
    expect(erased).toEqual([]);
    expect(anonymized).toEqual([]);
  });

  it('records the Speaking provider boundary as action required', async () => {
    const executors = endUserErasureStepExecutors(erasureStepFixture());

    await expect(
      executors['speaking_provider']?.(claim('speaking_provider')),
    ).resolves.toEqual({
      kind: 'action_required',
      errorCode: 'no_provider_contract',
    });
  });

  it('declares every dynamic gate by step name in one map', () => {
    // The gates are the ordering rules the static graph cannot express; a
    // rule that exists only inside a body is invisible to this map.
    expect(Object.keys(ERASURE_STEP_GATES).sort()).toEqual([
      'logs',
      'usage_records',
      'writing_dev_provider',
    ]);
  });
});
