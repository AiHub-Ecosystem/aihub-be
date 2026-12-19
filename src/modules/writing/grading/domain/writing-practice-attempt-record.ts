import type { SubmittedAnswers } from './writing-practice-attempt';
import type { GradeVerificationEvidence } from './writing-practice-verification';

export interface PracticeAttemptScore {
  readonly correctCount: number;
  readonly total: number;
}

/**
 * One attempt as the work branch leaves it: everything the request and the
 * exercise snapshot decide, before the completion transaction stamps the
 * server receipt time (ADR-0254 decision 16). The attempted `status` is the
 * unverified short-writing value; only completion can verify it.
 */
export interface PracticeAttemptDraft {
  readonly attemptId: string;
  readonly exerciseId: string;
  readonly answers: SubmittedAnswers;
  readonly reportedScore: PracticeAttemptScore | null;
  readonly verifiedScore: PracticeAttemptScore | null;
  readonly aggregateTenths?: number | null;
  readonly gradeVerification?: GradeVerificationEvidence | null;
  readonly durationMs: number | null;
  readonly completedAt: string | null;
  readonly status: 'verified' | 'unverified';
}

/**
 * One immutable practice attempt after the completion transaction stamped
 * its server receipt time. It is the record the attempt store keeps and the
 * attempt history reads back.
 */
export interface PracticeAttemptRecord extends PracticeAttemptDraft {
  readonly serverReceiptTime: string;
}
