import { canonicalJson } from '@/common/serialization/canonical-json';
import type { WritingPracticeExerciseContent } from '@/modules/writing/grading/domain/writing-practice-exercise';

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
