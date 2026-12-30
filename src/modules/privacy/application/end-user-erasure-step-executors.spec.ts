import { LONGEST_ROUTE_DEADLINE_MS } from '@/common/http/transport/server-timeouts';
import { erasureStepFixture } from '../../../../test/support/privacy/end-user-erasure-step-fixture';

import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import {
  ERASURE_STEP_GATES,
  countedErasureStep,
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

  // Completion follows what the store still holds, never how many rows one
  // pass erased (#2497): `erased` below `batchSize` proves nothing when the
  // store read a full batch and erased fewer.
  it.each([
    {
      label: 'a full batch read with fewer rows erased',
      rows: 4,
      erasable: 1,
      expected: { kind: 'progress', evidence: { erased: 1, pending: 3 } },
    },
    {
      label: 'a full batch with more rows behind it',
      rows: 3,
      erasable: 2,
      expected: { kind: 'progress', evidence: { erased: 2, pending: 1 } },
    },
    {
      label: 'exactly one batch of rows followed by none',
      rows: 2,
      erasable: 2,
      expected: { kind: 'completed', evidence: { erased: 2, pending: 0 } },
    },
    {
      label: 'a short batch followed by none',
      rows: 1,
      erasable: 2,
      expected: { kind: 'completed', evidence: { erased: 1, pending: 0 } },
    },
    {
      label: 'a subject with no rows',
      rows: 0,
      erasable: 2,
      expected: { kind: 'completed', evidence: { erased: 0, pending: 0 } },
    },
  ])(
    'reports $expected.kind after $label',
    async ({ rows, erasable, expected }) => {
      let remaining = rows;
      const executors = endUserErasureStepExecutors(
        erasureStepFixture({
          idempotencyRecords: countedErasureStep(
            async (_subject, limit) => {
              const erased = Math.min(remaining, limit, erasable);
              remaining -= erased;
              return erased;
            },
            async () => remaining,
          ),
        }),
        { batchSize: 2 },
      );

      await expect(
        executors.idempotency_records(claim('idempotency_records')),
      ).resolves.toEqual(expected);
    },
  );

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

  it('holds speaking job erasure while a Speaking job is live and deletes nothing', async () => {
    const erased: string[] = [];
    const expectedNotBefore = new Date('2026-12-15T12:03:00Z');
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        speakingGradingJobs: {
          eraseBatch: async () => {
            erased.push('job');
            return { erased: 1, pending: 0 };
          },
        },
        liveSpeakingJobs: async () => 1,
        databaseNow: async () => new Date('2026-12-15T12:02:00Z'),
      }),
    );

    await expect(
      executors['speaking_grading_jobs']?.(claim('speaking_grading_jobs')),
    ).resolves.toEqual({
      kind: 'held',
      notBefore: expectedNotBefore,
    });
    expect(erased).toEqual([]);
  });

  it('erases speaking jobs once no Speaking job is live', async () => {
    const erased: string[] = [];
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({
        speakingGradingJobs: {
          eraseBatch: async () => {
            erased.push('job');
            return { erased: 1, pending: 0 };
          },
        },
        liveSpeakingJobs: async () => 0,
      }),
    );

    await expect(
      executors['speaking_grading_jobs']?.(claim('speaking_grading_jobs')),
    ).resolves.toEqual({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });
    expect(erased).toEqual(['job']);
  });

  it('holds usage while a Speaking job is live and never erases it', async () => {
    const erased: string[] = [];
    const anonymized: string[] = [];
    const expectedNotBefore = new Date('2026-12-15T12:03:00Z');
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
        databaseNow: async () => new Date('2026-12-15T12:02:00Z'),
      }),
    );

    await expect(
      executors['usage_records']?.(claim('usage_records')),
    ).resolves.toEqual({
      kind: 'held',
      notBefore: expectedNotBefore,
    });
    expect(erased).toEqual([]);
    expect(anonymized).toEqual([]);
  });

  it('delegates the Speaking provider step to the configured provider calls', async () => {
    const speakingProvider = jest.fn(async () => ({
      kind: 'completed' as const,
      evidence: { environments: ['production', 'sandbox'] },
    }));
    const executors = endUserErasureStepExecutors(
      erasureStepFixture({ speakingProvider }),
    );

    await expect(
      executors['speaking_provider']?.(claim('speaking_provider')),
    ).resolves.toEqual({
      kind: 'completed',
      evidence: { environments: ['production', 'sandbox'] },
    });
    expect(speakingProvider).toHaveBeenCalledWith({
      subject: { organizationId: 'org_acme', endUserId: 'learner-1' },
    });
  });

  it('declares every dynamic gate by step name in one map', () => {
    // The gates are the ordering rules the static graph cannot express; a
    // rule that exists only inside a body is invisible to this map.
    expect(Object.keys(ERASURE_STEP_GATES).sort()).toEqual([
      'logs',
      'speaking_grading_jobs',
      'usage_records',
      'writing_dev_provider',
    ]);
  });
});
