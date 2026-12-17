import { createHash } from 'node:crypto';

import { canonicalJson } from '@/common/serialization/canonical-json';
import type {
  WritingPracticeExerciseContent,
  WritingPracticeExerciseOwner,
} from '@/modules/writing/grading/domain/writing-practice-exercise';

/**
 * The exercise identity (ADR-0254 decision 3) is derived, not drawn: the same
 * owner, caller session UUID and index always name the same exercise, in this
 * process and after the idempotency replay window, so reopening never needs a
 * lookup to learn the id and concurrent completions converge on one row.
 */
export function deriveWritingPracticeExerciseId(
  owner: WritingPracticeExerciseOwner,
  sessionId: string,
  exerciseIndex: number,
): string {
  // This digest is a deterministic exercise identifier, not a stored password
  // hash, so it is intentionally not a slow KDF: the input is an authenticated
  // API-key identity tuple, and the id must stay stable and cheap to recompute
  // on every request.
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        owner.environment,
        owner.organizationId,
        owner.endUserId,
        sessionId.toLowerCase(),
        exerciseIndex,
      ]),
    )
    .digest('hex');
  const variant = ((Number.parseInt(digest.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `${variant}${digest.slice(18, 20)}`,
    digest.slice(20, 32),
  ].join('-');
}

/**
 * Snapshot identity (ADR-0254 decision 8) is `meta` + `exercise` only: the
 * plan is the provider's current view and may grow between the first response
 * and a reopen, and `exercise_id` is AIHUB's own addition to `meta`.
 */
export function practiceExerciseContentEqual(
  left: WritingPracticeExerciseContent,
  right: WritingPracticeExerciseContent,
): boolean {
  const withoutExerciseId = (meta: Readonly<Record<string, unknown>>) => {
    const copy: Record<string, unknown> = { ...meta };
    delete copy['exercise_id'];
    return copy;
  };
  return (
    canonicalJson(withoutExerciseId(left.meta)) ===
      canonicalJson(withoutExerciseId(right.meta)) &&
    canonicalJson(left.exercise) === canonicalJson(right.exercise)
  );
}
