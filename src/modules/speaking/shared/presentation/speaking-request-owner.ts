import { userIdentityRequired } from '@/common/errors/user-identity-required';
import {
  type AuthenticatedRequest,
  getAuthenticatedApiKey,
} from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import { speakingAudioEnvironment } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type { SpeakingGradingJobOwner } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';

/** Who an authenticated Speaking request acts for: Organization, End User and environment. */
export function speakingRequestOwner(
  request: AuthenticatedRequest,
): SpeakingGradingJobOwner {
  const authenticated = getAuthenticatedApiKey(request);
  const identity = request.aihubIdentity;
  if (identity === undefined) {
    throw userIdentityRequired();
  }
  return {
    organizationId: authenticated.organizationId,
    endUserId: identity.userId,
    environment: speakingAudioEnvironment(authenticated.environment),
  };
}
