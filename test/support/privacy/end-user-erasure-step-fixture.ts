import type { EndUserErasureStoreSteps } from '@/modules/privacy/application/end-user-erasure-step-executors';

/** A no-effect in-memory step set for sweep and executor specs. */
export function erasureStepFixture(
  overrides: Partial<EndUserErasureStoreSteps> = {},
): EndUserErasureStoreSteps {
  const erased = async () => ({ erased: 0, pending: 0 });
  return {
    writingChartUploads: { eraseBatch: erased },
    speakingAudio: { eraseBatch: erased },
    speakingGradingJobs: { eraseBatch: erased },
    speakingResultOwnership: { eraseBatch: erased },
    idempotencyRecords: { eraseBatch: erased },
    writingPracticeAttempts: { eraseBatch: erased },
    writingPracticeGrades: { eraseBatch: erased },
    writingPracticeExercises: { eraseBatch: erased },
    usageRecords: { eraseBatch: erased },
    writingPracticeAssignments: { eraseBatch: erased },
    pendingIdempotency: async () => 0,
    liveSpeakingJobs: async () => 0,
    practiceUpstreams: async () => ({ upstreams: [], truncated: false }),
    writingProvider: async () => ({ kind: 'completed', evidence: {} }),
    speakingProvider: async () => ({ kind: 'completed', evidence: {} }),
    databaseNow: async () => new Date('2026-12-15T12:02:00Z'),
    ...overrides,
  };
}
