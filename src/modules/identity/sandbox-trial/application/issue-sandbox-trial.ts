import { createHash } from 'node:crypto';

import { AppError } from '@/common/errors/app-error';
import {
  type createSandboxTrialGrant,
  sandboxTrialDenied,
} from './sandbox-trial-policy';

export const SANDBOX_TRIAL_ISSUER = Symbol('SANDBOX_TRIAL_ISSUER');

export type SandboxTrialRefusal =
  | 'not_approved'
  | 'organization_ineligible'
  | 'caller_limit'
  | 'monthly_limit';

export type SandboxTrialIssuanceOutcome =
  | { readonly kind: SandboxTrialRefusal }
  | {
      readonly kind: 'issued';
      readonly grant: ReturnType<typeof createSandboxTrialGrant>;
    };

export interface SandboxTrialRecordPort {
  issue(input: {
    readonly organizationId: string;
    readonly approvedMonth: string;
    readonly callerGroupHash: string;
  }): Promise<SandboxTrialIssuanceOutcome>;
}

export function sandboxTrialRefused(reason: SandboxTrialRefusal): AppError {
  if (reason === 'caller_limit' || reason === 'monthly_limit') {
    return new AppError({
      code: 'RATE_LIMITED',
      message: 'Sandbox trial issuance limit reached',
      retryable: true,
    });
  }
  return sandboxTrialDenied();
}

export class IssueSandboxTrial {
  constructor(
    private readonly records: SandboxTrialRecordPort,
    private readonly organizationId: string | undefined,
    private readonly approvedMonth: string | undefined,
  ) {}

  async issue(callerGroup: string): Promise<SandboxTrialIssuanceOutcome> {
    if (this.organizationId === undefined || this.approvedMonth === undefined) {
      return Promise.resolve({ kind: 'not_approved' });
    }

    return this.records.issue({
      organizationId: this.organizationId,
      approvedMonth: this.approvedMonth,
      callerGroupHash: createHash('sha256')
        .update('aihub-sandbox-trial-caller:')
        .update(callerGroup)
        .digest('hex'),
    });
  }
}
