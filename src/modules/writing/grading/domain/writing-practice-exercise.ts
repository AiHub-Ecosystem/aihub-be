export interface WritingPracticeExerciseOwner {
  readonly environment: string;
  readonly organizationId: string;
  readonly endUserId: string;
}

export interface WritingPracticeExerciseContent {
  readonly meta: Readonly<Record<string, unknown>>;
  readonly exercise: readonly unknown[];
  readonly plannedTypes: readonly unknown[];
}

const EXERCISE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isWritingPracticeExerciseId(value: string): boolean {
  return EXERCISE_ID_PATTERN.test(value);
}
