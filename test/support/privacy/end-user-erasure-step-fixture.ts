import type { EndUserErasureStoreSteps } from '@/modules/privacy/application/end-user-erasure-step-executors';

/** A no-effect in-memory step set for sweep and executor specs. */
export function erasureStepFixture(
  overrides: Partial<EndUserErasureStoreSteps> = {},
): EndUserErasureStoreSteps {
  return {
    idempotency: { countPending: async () => 0, eraseBatch: async () => 0 },
    chartUploads: { execute: async () => ({ erased: 0, pending: 0 }) },
    speakingAudio: { execute: async () => ({ erased: 0, pending: 0 }) },
    speakingJobs: { execute: async () => 0, countLive: async () => 0 },
    speakingOwnership: { execute: async () => 0 },
    usage: { anonymizeActorBatch: async () => 0 },
    practice: {
      listSubjectUpstreams: async () => ({ upstreams: [], truncated: false }),
      eraseSubjectAssignments: async () => 0,
    },
    practiceExercises: { execute: async () => ({ erased: 0 }) },
    practiceAttempts: {
      eraseAttempts: async () => 0,
      eraseGrades: async () => 0,
    },
    writingProvider: async () => ({ kind: 'completed', evidence: {} }),
    databaseNow: async () => new Date('2026-12-15T12:02:00Z'),
    ...overrides,
  };
}
