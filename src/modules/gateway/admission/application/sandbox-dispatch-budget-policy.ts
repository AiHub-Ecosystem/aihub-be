import { AppError } from '@/common/errors/app-error';

export const SANDBOX_ENVIRONMENT_MONTHLY_LIMIT = 500;
export const SANDBOX_ACCOUNT_MONTHLY_LIMIT = 10;
export const SANDBOX_STANDING_MONTHLY_RESERVE = 100;
export const SANDBOX_STANDING_ENTITLEMENT = 'sandbox_standing';

export type SandboxDispatchPool = 'customer' | 'standing';

export interface SandboxOrganizationPolicyInput {
  readonly creatorId: string | null | undefined;
  readonly entitlements: readonly string[];
}

export interface SandboxOrganizationPolicy {
  readonly creatorId: string | null;
  readonly standing: boolean;
}

export function sandboxPolicyUnavailable(
  message = 'Sandbox organization policy is unavailable',
): AppError {
  return new AppError({
    code: 'INTERNAL_ERROR',
    message,
    publicMessage: 'Internal server error',
    retryable: true,
  });
}

export function sandboxOrganizationPolicy(
  input: SandboxOrganizationPolicyInput,
): SandboxOrganizationPolicy {
  const standing = input.entitlements.includes(SANDBOX_STANDING_ENTITLEMENT);
  if (
    input.creatorId === undefined ||
    (input.creatorId === null && !standing)
  ) {
    throw sandboxPolicyUnavailable();
  }
  return {
    creatorId: input.creatorId,
    standing,
  };
}

export function sandboxRequiresOrganizationPolicy(
  isTrial: boolean,
  heldPool: string | undefined,
): boolean {
  return !isTrial && heldPool !== 'standing';
}

export function sandboxReservationPolicy(input: {
  readonly isTrial: boolean;
  readonly heldPool: string | undefined;
  readonly organization: SandboxOrganizationPolicy | undefined;
}): {
  readonly pool: SandboxDispatchPool;
  readonly accountCreatorId: string | undefined;
} {
  const pool =
    input.heldPool ??
    (input.organization?.standing === true ? 'standing' : 'customer');
  if (pool !== 'customer' && pool !== 'standing')
    throw sandboxPolicyUnavailable();
  const accountCapped = !input.isTrial && pool === 'customer';
  const creatorId = input.organization?.creatorId ?? undefined;
  if (accountCapped && creatorId === undefined)
    throw sandboxPolicyUnavailable();
  return { pool, accountCreatorId: accountCapped ? creatorId : undefined };
}

const SANDBOX_TRIAL_MONTHLY_LIMIT = 50;
const SANDBOX_TRIAL_KEY_LIMIT = 2;

export interface TrialDispatchConfiguration {
  readonly organizationId: string | undefined;
  readonly approvedMonth: string | undefined;
}

interface SandboxDispatchCounts {
  readonly pool?: SandboxDispatchPool;
  readonly organizationCount: number;
  readonly organizationLimit: number;
  readonly accountCount?: number;
  readonly accountLimit?: number;
  readonly environmentCount: number;
  readonly environmentLimit?: number;
  readonly customerPoolCount?: number;
  readonly standingPoolCount?: number;
  readonly standingPoolLimit?: number;
  readonly trial?: {
    readonly keyCount: number;
    readonly monthlyCount: number;
    readonly alreadyReserved?: boolean;
  };
}

type SandboxDispatchRefusal =
  | 'organization_limit'
  | 'account_limit'
  | 'customer_pool_limit'
  | 'standing_pool_limit'
  | 'shared_limit'
  | 'trial_limit'
  | 'key_limit';

export type SandboxReservationOutcome =
  | SandboxDispatchRefusal
  | 'reserved'
  | 'held'
  | 'reservation_conflict'
  | 'policy_unavailable'
  | 'organization_policy_unavailable'
  | 'unavailable';

export function sandboxDispatchRefusal(
  input: SandboxDispatchCounts,
): SandboxDispatchRefusal | undefined {
  const environmentLimit =
    input.environmentLimit ?? SANDBOX_ENVIRONMENT_MONTHLY_LIMIT;
  const standingPoolLimit =
    input.standingPoolLimit ?? SANDBOX_STANDING_MONTHLY_RESERVE;
  const keyUnits = input.trial
    ? input.trial.keyCount - (input.trial.alreadyReserved === true ? 1 : 0)
    : 0;
  if (input.trial !== undefined && keyUnits >= SANDBOX_TRIAL_KEY_LIMIT)
    return 'key_limit';
  if (input.organizationCount >= input.organizationLimit)
    return 'organization_limit';
  if (
    input.accountCount !== undefined &&
    input.accountLimit !== undefined &&
    input.accountCount >= input.accountLimit
  )
    return 'account_limit';
  if (input.trial && input.trial.monthlyCount >= SANDBOX_TRIAL_MONTHLY_LIMIT)
    return 'trial_limit';
  if (
    input.pool !== 'standing' &&
    input.customerPoolCount !== undefined &&
    input.customerPoolCount >= environmentLimit - standingPoolLimit
  )
    return 'customer_pool_limit';
  if (
    input.pool === 'standing' &&
    input.standingPoolCount !== undefined &&
    input.standingPoolCount >= standingPoolLimit
  )
    return 'standing_pool_limit';
  if (input.environmentCount >= environmentLimit) return 'shared_limit';
  return undefined;
}

export function trialOrganizationDispatchLimit(
  organizationLimit: number,
  otherTrialReservations: number,
): number {
  return Math.max(
    0,
    Math.min(
      organizationLimit,
      SANDBOX_TRIAL_MONTHLY_LIMIT - otherTrialReservations,
    ),
  );
}

export function sandboxReservationAccepted(
  outcome: SandboxReservationOutcome,
): boolean {
  if (outcome === 'organization_policy_unavailable') {
    throw sandboxPolicyUnavailable();
  }
  if (outcome === 'policy_unavailable') {
    throw sandboxPolicyUnavailable('Sandbox allowance policy is unavailable');
  }
  if (outcome === 'unavailable') {
    throw new AppError({
      code: 'FORBIDDEN',
      message: 'Sandbox trial is unavailable',
      retryable: false,
    });
  }
  if (outcome === 'key_limit') {
    throw new AppError({
      code: 'QUOTA_EXCEEDED',
      message: 'Sandbox trial key dispatch allowance exhausted',
      retryable: false,
    });
  }
  return outcome === 'held' || outcome === 'reserved';
}
