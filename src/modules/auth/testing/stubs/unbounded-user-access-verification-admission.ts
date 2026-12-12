import {
  USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
  UserAccessVerificationAdmission,
} from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';

/** For specs that are not about pre-verification admission (ADR-0253). */
export function unboundedUserAccessVerificationAdmission(): UserAccessVerificationAdmission {
  return new UserAccessVerificationAdmission({
    ...USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
    attemptsPerCallerGroup: Number.MAX_SAFE_INTEGER,
    maxInFlight: Number.MAX_SAFE_INTEGER,
  });
}
