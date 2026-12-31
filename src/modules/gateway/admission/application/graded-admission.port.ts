import type { OperationId } from '@/catalog/operations/operation-id';

import type { OrganizationRetryBudgetPolicy } from '@/modules/gateway/graded-request/application/retry-budget-policy';
import type { RateLimitStanding } from './rate-limiter.port';

export interface GradedAdmissionRequest {
  readonly apiKeyId: string;
  readonly rateLimitRpm: number;
  readonly sandboxRateLimitRpm?: number;
  readonly organizationId: string;
  readonly requestId: string;
  readonly operation: OperationId;
  readonly idempotencyKey?: string;
  /**
   * The request environment, which scopes the retry budget: Sandbox and
   * Production keep separate counters and seen-ledgers per Organization, so
   * Sandbox traffic neither grows nor consumes the Production allowance
   * (#2404). The Organization-wide sharing across environments was never
   * decided (unlike ADR-0113's Organization-wide counter) and stops here.
   */
  readonly environment: 'production' | 'sandbox';
  readonly monthlyRequestQuota: number | null;
  readonly hardStopOnQuota: boolean;
  readonly retryBudgetPolicy: OrganizationRetryBudgetPolicy;
}

export type GradedAdmissionDecision =
  /** `quotaUnverified`: the quota counter was lost and could not be rebuilt. */
  (
    | { readonly stage: 'admitted'; readonly quotaUnverified?: true }
    | { readonly stage: 'rate_limit'; readonly retryAfterMs: number }
    | { readonly stage: 'retry_budget'; readonly retryAfterMs: number }
    | { readonly stage: 'quota'; readonly quota: number }
  ) & { readonly rate?: RateLimitStanding };

/** A decision that refuses the request, at the stage that refused it. */
export type GradedAdmissionRefusal = Extract<
  GradedAdmissionDecision,
  { readonly stage: 'rate_limit' | 'retry_budget' | 'quota' }
>;

export interface GradedAdmissionPort {
  consume(request: GradedAdmissionRequest): Promise<GradedAdmissionDecision>;
}

export const GRADED_ADMISSION = Symbol('GRADED_ADMISSION');
