import type { AihubEnvironment } from '@/common/request-context/aihub-environment';

export type UserIdentityMode = 'declared_id' | 'signed_assertion';

export interface RequestContext {
  readonly requestId: string;
  readonly receivedAt: Date;
  readonly deadlineAt: Date;
  readonly operationTimeoutMs: number;
  readonly organizationId?: string;
  readonly apiKeyId?: string;
  readonly environment?: AihubEnvironment;
  readonly userId?: string;
  readonly identityMode?: UserIdentityMode;
  readonly idempotencyKey?: string;
  readonly scopes: readonly string[];
  readonly signal: AbortSignal;
  readonly onBeforeDownstreamSend?: () => Promise<void>;
}
