import { internalError } from '@/common/errors/app-error';
import {
  type AuthenticatedRequest,
  getAuthenticatedApiKey,
} from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

/** The owner tuple every Writing practice route scopes its data by. */
export function ownerOf(
  request: AuthenticatedRequest,
): WritingPracticeExerciseOwner {
  const authenticated = getAuthenticatedApiKey(request);
  const identity = request.aihubIdentity;
  if (identity === undefined) {
    throw internalError('writing practice identity is missing');
  }
  return {
    environment: authenticated.environment,
    organizationId: authenticated.organizationId,
    endUserId: identity.userId,
  };
}
