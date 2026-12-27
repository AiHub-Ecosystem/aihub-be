import { isAllowedTask1ImageUrl } from './task1-image-url.policy';
import {
  type CriterionId,
  WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH,
  type WritingExerciseErrorCriterion,
} from './writing-policy-vocabulary';

function isCriterionAllowedForTask(
  writingTask: 1 | 2,
  criterion: CriterionId,
): boolean {
  return writingTask === 1
    ? criterion !== 'task_response'
    : criterion !== 'task_achievement';
}

export function isValidWritingExerciseError(
  writingTask: 1 | 2,
  input: WritingExerciseErrorCriterion,
): boolean {
  return (
    isCriterionAllowedForTask(writingTask, input.criterion) &&
    (input.image_url == null ||
      (writingTask === 1 &&
        isAllowedTask1ImageUrl(
          input.image_url,
          WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH,
        )))
  );
}

export function isValidWritingExerciseImage(imageUrl: string | null): boolean {
  return (
    imageUrl === null ||
    isAllowedTask1ImageUrl(imageUrl, WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH)
  );
}

// ADR-0101 fixes the shared SeaweedFS chart host across Production and Sandbox.
const WRITING_CHART_PUBLIC_HOST = 's3.wispace.app';

export function isAllowedWritingChartImageUrl(value: string): boolean {
  if (!isAllowedTask1ImageUrl(value, WRITING_EXERCISE_IMAGE_URL_MAX_LENGTH)) {
    return false;
  }
  return new URL(value).hostname.toLowerCase() === WRITING_CHART_PUBLIC_HOST;
}
