import { AppError } from '@/common/errors/app-error';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { RequestContext } from '@/common/request-context/request-context';
import type { TrialDispatchAuthorization } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import {
  sandboxTrialApprovedForMonth,
  sandboxTrialDenied,
} from './sandbox-trial-policy';

export type TrialKeyReader = (
  organizationId: string,
  apiKeyId: string,
  userId: string,
) => Promise<
  | {
      readonly status: string;
      readonly expiresAt: Date | null;
      readonly organizationStatus: string;
      readonly entitlements: readonly string[];
      readonly readFromStandby: boolean;
    }
  | undefined
>;

export function authorizeTrialDispatch(
  readKey: TrialKeyReader,
  organizationId: string | undefined,
  approvedMonth: string | undefined,
): TrialDispatchAuthorization {
  return (context): Promise<void> | undefined => {
    if (
      organizationId === undefined ||
      context.environment !== AIHUB_ENVIRONMENT.sandbox ||
      context.organizationId !== organizationId
    )
      return undefined;

    return recheck(context, organizationId, approvedMonth, readKey);
  };
}

async function recheck(
  { apiKeyId, userId }: RequestContext,
  organizationId: string,
  approvedMonth: string | undefined,
  readKey: TrialKeyReader,
): Promise<void> {
  if (apiKeyId === undefined || userId === undefined)
    throw sandboxTrialDenied();
  const key = await readKey(organizationId, apiKeyId, userId);
  const now = new Date();
  if (
    key === undefined ||
    // A standby can lag the credential write, so it never authorizes a dispatch.
    key.readFromStandby ||
    key.status !== 'active' ||
    !(key.expiresAt instanceof Date) ||
    !(key.expiresAt > now)
  ) {
    throw new AppError({
      code: 'UNAUTHORIZED',
      message: 'API key is invalid or expired',
      retryable: false,
    });
  }
  if (
    key.organizationStatus !== 'active' ||
    !key.entitlements.includes('writing') ||
    !sandboxTrialApprovedForMonth(approvedMonth, now)
  )
    throw sandboxTrialDenied();
}
