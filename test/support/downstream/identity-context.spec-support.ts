import type { UserIdentityMode } from '@/common/request-context/request-context';
import { createRequestContext } from '@/common/request-context/request-context.factory';

export function captureIdentityError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the action to throw');
}

export function createIdentityContext(
  userId?: string,
  organizationId: string | null = 'org_acme',
  identityMode: UserIdentityMode | null = 'declared_id',
) {
  return createRequestContext({
    requestId: 'req_01M2MNRPCGCT96P54KDBE82MH7',
    receivedAt: new Date(),
    deadlineMs: 5_000,
    ...(organizationId === null ? {} : { organizationId }),
    ...(userId === undefined ? {} : { userId }),
    ...(identityMode === null ? {} : { identityMode }),
    scopes: [],
  });
}
