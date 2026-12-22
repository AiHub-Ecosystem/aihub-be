import type { RequestContext } from '@/common/request-context/request-context';

export type TrialDispatchAuthorization = (
  context: RequestContext,
) => Promise<void> | undefined;

export const SANDBOX_TRIAL_DISPATCH_AUTHORIZATION = Symbol(
  'SANDBOX_TRIAL_DISPATCH_AUTHORIZATION',
);

export interface SandboxDispatchReservation {
  readonly organizationId: string;
  readonly requestId: string;
  readonly apiKeyId?: string;
}

/**
 * The Sandbox allowance as it stands for one Organization in the current UTC
 * month. Advisory: it is what a demo validation reports, never an admission.
 */
export interface SandboxAllowanceSnapshot {
  readonly monthlyLimit: number;
  readonly reserved: number;
  readonly sharedMonthlyLimit: number;
  readonly sharedReserved: number;
}

export interface SandboxDispatchBudgetPort {
  /**
   * Durably reserves one dispatch. `false` means the Organization or shared
   * allowance is spent; a rejection throws, because an unreadable policy store
   * must not be reported as an exhausted allowance. Admission reads the
   * persisted allowance inside the same transaction as the counts, so a
   * concurrent request cannot take the last available unit and a lowering
   * override takes effect atomically.
   * A held job ID is reused within its UTC month. Across rollover, admission
   * checks the dispatch month's policy and counts, then moves the same row
   * atomically. A refused move releases the old unit in that transaction,
   * including when policy is missing, before returning or throwing. Callers
   * must still prove dispatch ownership before sending to the AI service.
   */
  reserve(input: SandboxDispatchReservation): Promise<boolean>;
  release(organizationId: string, requestId: string): Promise<void>;
  /**
   * The allowance for one Organization in the UTC month of `monthStart`, or
   * for the current month when it is omitted. null when policy state cannot
   * be read; callers must not assume a default.
   */
  allowanceFor(
    organizationId: string,
    monthStart?: Date,
  ): Promise<SandboxAllowanceSnapshot | null>;
}

export const SANDBOX_DISPATCH_BUDGET = Symbol('SANDBOX_DISPATCH_BUDGET');
