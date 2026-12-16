import { AppError } from '@/common/errors/app-error';
import { recordAuthLoginDelayedAttempt } from '@/common/observability/metrics/auth-login-delay-metric';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';

import type { AuthRateLimiterPort } from './auth-rate-limiter.port';

type AuthRateLimit = Parameters<AuthRateLimiterPort['consume']>[0];
type AuthRateLimitDecision = Awaited<
  ReturnType<AuthRateLimiterPort['consume']>
> &
  Pick<AuthRateLimit, 'scope'>;

/**
 * The one refusal every authentication budget answers with, because ADR-0096
 * promises the same answer on every route: `429 RATE_LIMITED`, retryable, the
 * wait in `retry_after_ms`, and `Retry-After` on the response.
 *
 * The refusal is built here rather than by each caller, so an integrator cannot
 * tell login from verification from password recovery. The filter sends the
 * header whenever there is a wait, and a refusal that knows no wait carries
 * neither.
 */
export function authRateLimited(retryAfterMs: number | undefined): AppError {
  return new AppError({
    code: 'RATE_LIMITED',
    message: 'Too many requests',
    retryable: true,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

/**
 * Several dimensions can refuse the same request, and the wait the caller must
 * observe is the longest one still standing. Reporting a shorter one invites a
 * retry that is refused again, and a refusal that is wrong about when to come
 * back is worse than one that admits it does not know.
 */
function longestWaitStanding(
  decisions: readonly AuthRateLimitDecision[],
): number | undefined {
  let longest: number | undefined;
  for (const decision of decisions) {
    if (decision.allowed || decision.retryAfterMs === undefined) {
      continue;
    }
    longest =
      longest === undefined
        ? decision.retryAfterMs
        : Math.max(longest, decision.retryAfterMs);
  }
  return longest;
}

function jittered(waitMs: number): number {
  return Math.round(waitMs * (0.8 + Math.random() * 0.4));
}

function refuseIfRateLimited(
  decisions: readonly AuthRateLimitDecision[],
): void {
  const refused = decisions.filter((decision) => !decision.allowed);
  if (refused.length > 0) {
    const wait = longestWaitStanding(refused);
    const prefixOnly = refused.every(
      (decision) => decision.scope === 'auth_argon2_prefix',
    );
    throw authRateLimited(
      prefixOnly && wait !== undefined ? Math.max(1_000, jittered(wait)) : wait,
    );
  }
}

async function applyRateLimits(
  limiter: AuthRateLimiterPort,
  limits: readonly AuthRateLimit[],
  verb: 'check' | 'consume',
): Promise<void> {
  const decisions: AuthRateLimitDecision[] = await Promise.all(
    limits.map(async (limit) => ({
      ...(await limiter[verb](limit)),
      scope: limit.scope,
    })),
  );
  refuseIfRateLimited(decisions);
}

/**
 * Reads every dimension without spending any of them, as ADR-0096 requires of
 * the gate in front of password and second-factor proof: a caller that is
 * admitted is not charged for the admission.
 */
export async function checkAuthRateLimits(
  limiter: AuthRateLimiterPort,
  limits: readonly AuthRateLimit[],
): Promise<void> {
  await applyRateLimits(limiter, limits, 'check');
}

/**
 * Spends every dimension, then refuses once. The refusal is built after the last
 * dimension rather than at the first one, so the wait it reports is the whole
 * picture; a dimension left unspent behind a refusal would hand the next attempt
 * a fresh budget on the very bucket the caller was told to wait out.
 */
export async function enforceAuthRateLimits(
  limiter: AuthRateLimiterPort,
  limits: readonly AuthRateLimit[],
): Promise<void> {
  await applyRateLimits(limiter, limits, 'consume');
}

/**
 * Spends like enforceAuthRateLimits and counts a refusal on the shared
 * rejection metric. Used by the Bearer budgets (ADR-0206, ADR-0207), which are
 * admission seams rather than proof gates.
 */
export async function enforceAuthRateLimitsWithRejectionMetric(
  limiter: AuthRateLimiterPort,
  limits: readonly AuthRateLimit[],
): Promise<void> {
  try {
    await enforceAuthRateLimits(limiter, limits);
  } catch (error) {
    if (error instanceof AppError && error.code === 'RATE_LIMITED') {
      recordRejected('rate_limit');
    }
    throw error;
  }
}

export interface AuthRateLimitDelayPolicy {
  readonly stepMs: number;
  readonly maxMs: number;
}

/**
 * ADR-0268: a budget that delays instead of refusing. The non-consuming
 * check reads the recorded failure count; at or past the limit the attempt
 * sleeps here, before any credential proof, and then proceeds — a correct
 * proof still succeeds and an incorrect one still gets the generic failure.
 * A limiter that reports no count reads as zero, leaving the dimension inert
 * rather than guessed.
 */
export async function applyAuthRateLimitDelay(
  limiter: AuthRateLimiterPort,
  limit: AuthRateLimit,
  policy: AuthRateLimitDelayPolicy,
): Promise<void> {
  const decision = await limiter.check(limit);
  const count = decision.count ?? 0;
  if (count < limit.limit) {
    return;
  }
  const delayMs = Math.min(
    policy.maxMs,
    jittered((count - limit.limit + 1) * policy.stepMs),
  );
  recordAuthLoginDelayedAttempt();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}
