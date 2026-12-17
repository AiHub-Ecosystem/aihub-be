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
