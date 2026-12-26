export interface RateLimitRequest {
  readonly organizationId: string;
  readonly apiKeyId: string;
  /** The Organization's commercial allowance across all API keys. */
  readonly rateLimitRpm: number;
  /** Sandbox-only ceiling spent against the selected Sandbox bucket. */
  readonly sandboxRateLimitRpm?: number;
  readonly sandboxBucket?: 'embed';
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
