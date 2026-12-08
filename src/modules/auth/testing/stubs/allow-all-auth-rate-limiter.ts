import type { AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';

export const ALLOW_ALL_AUTH_RATE_LIMITER: AuthRateLimiterPort = {
  check: async () => ({ allowed: true }),
  consume: async () => ({ allowed: true }),
};
