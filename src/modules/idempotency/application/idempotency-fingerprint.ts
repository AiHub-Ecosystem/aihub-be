import { createHash } from 'node:crypto';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';

import { canonicalJson } from '@/common/serialization/canonical-json';
import type { IdempotencyOperation } from './idempotency-operation';

export type IdempotencyEnvironment = 'production' | 'sandbox';

/** Normalizes non-production runtime aliases (`development`, `staging`) onto `'production'`. */
export function idempotencyEnvironment(
  value: string | undefined,
): IdempotencyEnvironment {
  return value === 'sandbox' ? 'sandbox' : 'production';
}

export interface IdempotencyFingerprintInput {
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly environment: IdempotencyEnvironment | null;
  readonly actorId: string;
  readonly requestBody: unknown;
}

export function createIdempotencyFingerprint(
  input: IdempotencyFingerprintInput,
): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        organization_id: input.organizationId,
        operation: input.operation,
        ...(input.environment === null ||
        input.environment === AIHUB_ENVIRONMENT.production
          ? {}
          : { environment: input.environment }),
        actor_id: input.actorId,
        request: input.requestBody,
      }),
    )
    .digest('hex');
}
