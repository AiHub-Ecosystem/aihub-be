import { UserAccessVerificationAdmission } from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';

/** For specs that are not about pre-verification admission (ADR-0253). */
export function unboundedUserAccessVerificationAdmission(): UserAccessVerificationAdmission {
  return new UserAccessVerificationAdmission({
    attemptsPerCallerGroup: Number.MAX_SAFE_INTEGER,
    windowMs: 60_000,
    maxInFlight: Number.MAX_SAFE_INTEGER,
    maxCallerGroups: 10_000,
  });
}
