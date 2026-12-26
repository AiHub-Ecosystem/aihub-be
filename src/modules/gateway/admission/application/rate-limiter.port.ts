export interface RateLimitRequest {
  readonly organizationId: string;
  readonly apiKeyId: string;
  /** The Organization's commercial allowance across all API keys. */
  readonly rateLimitRpm: number;
  /** Sandbox-only ceiling retained per API key alongside the Organization bucket. */
  readonly sandboxRateLimitRpm?: number;
  /**
   * Sandbox-only ceiling for the calls that spend no provider quota. Replaces
   * `sandboxRateLimitRpm` on such a call, so the API-key cap is not spent; the
   * caller supplies a subject shared by every session of the creating key.
   */
  readonly sandboxEmbedRateLimitRpm?: number;
}

export const SANDBOX_EMBED_RATE_LIMIT_RPM = 120;

/** Where an Organization stands in its current window, for `RateLimit` headers. */
export interface RateLimitStanding {
  readonly limit: number;
  readonly remaining: number;
  readonly resetInMs: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterMs?: number;
  readonly standing?: RateLimitStanding;
}

export interface RateLimiterPort {
  consume(request: RateLimitRequest): Promise<RateLimitDecision>;
}

export const RATE_LIMITER = Symbol('RATE_LIMITER');
