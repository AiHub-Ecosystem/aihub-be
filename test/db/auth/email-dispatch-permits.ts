import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';

/** Admission stubs that always allow a send, for DB-lane dispatch specs. */
export const allowSendRateReservation = {
  reserve: async () => ({ reserved: true as const }),
};

export const allowProviderOutagePermit = {
  acquireSendPermit: async () => ({ allowed: true as const }),
  releaseProbe: async () => undefined,
  recordProviderFailure: async (retryAfterMs: number) => retryAfterMs,
  recordProviderReachable: async () => undefined,
  readOutageDurationMs: async () => 0,
};

export const allowInvitationEmailRateLimit = {
  check: async () => ({ allowed: true as const }),
  consume: async () => ({ allowed: true as const }),
} satisfies AuthRateLimiterPort;
