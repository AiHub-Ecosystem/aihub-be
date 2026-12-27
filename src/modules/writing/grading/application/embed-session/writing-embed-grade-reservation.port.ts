import { backgroundHardDeadlineMs } from '@/common/http/runtime/shutdown-budget';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

export const EMBED_SESSION_GRADE_LIMIT = 5;
export const EMBED_SESSION_GRADE_WINDOW_MS = 24 * 60 * 60 * 1_000;
/**
 * Lease held by an uncommitted reservation so a crash between reservation and
 * completion stops counting shortly after the route's hard deadline instead of
 * blocking the learner for 24 hours.
 */
export function embedSessionGradeLeaseMs(operationTimeoutMs: number): number {
  return backgroundHardDeadlineMs(operationTimeoutMs) + 60_000;
}

export type ReserveEmbedGradeResult =
  | { readonly kind: 'reserved'; readonly reservationId: string }
  | { readonly kind: 'limit_exceeded'; readonly retryAfterMs: number }
  | { readonly kind: 'not_found' };

export interface WritingEmbedGradeReservationRepositoryPort {
  /**
   * Serializes on the owning exercise row, checks active reservations in the
   * rolling 24-hour window, and durably inserts a leased reservation if a slot
   * is available. Returns `not_found` when the exercise no longer belongs to
   * the owner.
   */
  reserve(input: {
    readonly reservationId: string;
    readonly owner: WritingPracticeExerciseOwner;
    readonly exerciseId: string;
    readonly questionNo: number;
    readonly limit: number;
    readonly windowMs: number;
    readonly leaseMs: number;
  }): Promise<ReserveEmbedGradeResult>;
  /**
   * Marks a reservation consumed inside the grade + idempotency completion
   * transaction and sets its expiry to 24 hours after `reserved_at`.
   */
  consume(transaction: unknown, reservationId: string): Promise<void>;
  /**
   * Deletes an uncommitted reservation so a failed unbilled grade frees its
   * slot immediately. Never removes a consumed reservation.
   */
  release(reservationId: string): Promise<void>;
  /** Removes up to `limit` expired reservations for bounded retention. */
  deleteExpired(cutoff: Date, limit: number): Promise<number>;
}

export const WRITING_EMBED_GRADE_RESERVATION_REPOSITORY = Symbol(
  'WRITING_EMBED_GRADE_RESERVATION_REPOSITORY',
);
