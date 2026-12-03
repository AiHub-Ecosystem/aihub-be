import { AppError, internalError } from '@/common/errors/app-error';

export const SANDBOX_ENVIRONMENT_MONTHLY_LIMIT = 500;

const SANDBOX_TRIAL_MONTHLY_LIMIT = 50;
const SANDBOX_TRIAL_KEY_LIMIT = 2;

export interface TrialDispatchConfiguration {
  readonly organizationId: string | undefined;
  readonly approvedMonth: string | undefined;
}

interface SandboxDispatchCounts {
  readonly organizationCount: number;
  readonly organizationLimit: number;
  readonly environmentCount: number;
  readonly trial?: {
    readonly keyCount: number;
    readonly monthlyCount: number;
    readonly alreadyReserved?: boolean;
  };
}

type SandboxDispatchRefusal =
  | 'organization_limit'
  | 'shared_limit'
  | 'trial_limit'
  | 'key_limit';

export type SandboxReservationOutcome =
  | SandboxDispatchRefusal
  | 'reserved'
  | 'held'
  | 'reservation_conflict'
  | 'policy_unavailable'
  | 'unavailable';

export function sandboxDispatchRefusal(
  input: SandboxDispatchCounts,
): SandboxDispatchRefusal | undefined {
  const keyUnits = input.trial
    ? input.trial.keyCount - (input.trial.alreadyReserved ? 1 : 0)
    : 0;
  if (input.trial && keyUnits >= SANDBOX_TRIAL_KEY_LIMIT) return 'key_limit';
  if (input.organizationCount >= input.organizationLimit)
    return 'organization_limit';
  if (input.trial && input.trial.monthlyCount >= SANDBOX_TRIAL_MONTHLY_LIMIT)
    return 'trial_limit';
  if (input.environmentCount >= SANDBOX_ENVIRONMENT_MONTHLY_LIMIT)
    return 'shared_limit';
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
  if (outcome === 'policy_unavailable') {
    throw internalError('Sandbox allowance policy is unavailable');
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
