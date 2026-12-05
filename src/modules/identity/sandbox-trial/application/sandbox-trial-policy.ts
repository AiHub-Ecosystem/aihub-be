import { randomUUID } from 'node:crypto';

import { AppError } from '@/common/errors/app-error';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { hasRequiredOrganizationApiKeyEntitlements } from '@/modules/identity/api-keys/application/organization-api-key-policy';
import type { GeneratedApiKey } from '@/modules/identity/api-keys/domain/api-key';
import { quotaPeriod } from '@/modules/metering/public/quota-counter';

const callerWindowMs = 24 * 60 * 60 * 1000;
const trialLifetimeMs = 60 * 60 * 1000;

export function sandboxTrialApprovedForMonth(
  approvedMonth: string | undefined,
  now: Date,
): boolean {
  return approvedMonth === quotaPeriod(now).key;
}

export function sandboxTrialDenied(): AppError {
  return new AppError({
    code: 'FORBIDDEN',
    message: 'Sandbox trial is unavailable',
    retryable: false,
  });
}

export function sandboxTrialIssuanceWindows(now: Date): {
  callerStart: Date;
  monthStart: Date;
} {
  return {
    callerStart: new Date(now.getTime() - callerWindowMs),
    monthStart: quotaPeriod(now).start,
  };
}

export function trialOrganizationEligible(
  organization: { status: string; entitlements: readonly string[] } | undefined,
  activeIdentityConfiguration: boolean,
): boolean {
  return (
    organization?.status === 'active' &&
    !activeIdentityConfiguration &&
    hasRequiredOrganizationApiKeyEntitlements(organization.entitlements, [
      'writing',
    ])
  );
}

export function sandboxTrialIssuanceLimit(
  callerCount: number,
  monthCount: number,
): 'caller_limit' | 'monthly_limit' | undefined {
  if (callerCount >= 3) return 'caller_limit';
  if (monthCount >= 100) return 'monthly_limit';
  return undefined;
}

export function createSandboxTrialGrant(now: Date): {
  key: GeneratedApiKey;
  userId: string;
  expiresAt: Date;
} {
  return {
    key: generateOrganizationApiKey(now, 'sandbox'),
    userId: randomUUID(),
    expiresAt: new Date(now.getTime() + trialLifetimeMs),
  };
}
