import { createHash, randomUUID } from 'node:crypto';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { FastifyReply } from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { userIdentityRequired } from '@/common/errors/user-identity-required';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { normalizeIdempotencyKey } from '@/modules/idempotency/public/idempotency-key';
import { invalidUserIdentity } from '@/modules/identity/shared/application/user-identity-errors';
import type {
  ResolvedUserIdentity,
  UserIdentityResolverPort,
} from '@/modules/identity/user-assertions/application/user-identity-resolver.port';
import type { AuthenticatedRequest } from './authenticated-request';

type UserIdentityStart = OperationId | 'upload';

export async function resolveRequestUserIdentity(
  request: AuthenticatedRequest,
  reply: () => FastifyReply,
  resolver: UserIdentityResolverPort,
  start: UserIdentityStart | undefined,
): Promise<ResolvedUserIdentity> {
  const { organizationId, environment, apiKeyId, rateLimitRpm } =
    request.aihubAuth ?? {};
  if (organizationId === undefined || environment === undefined) {
    throw new AppError({
      code: 'UNAUTHORIZED',
      message: 'Authentication is required',
      retryable: false,
    });
  }
  const header = request.headers['x-user-identity'];
  if (header !== undefined) {
    return resolveUserIdentity(header, organizationId, resolver, {
      ...(apiKeyId === undefined ? {} : { apiKeyId }),
      ...(rateLimitRpm === undefined
        ? {}
        : { failureBudgetLimit: rateLimitRpm }),
    });
  }
  if (start === undefined || environment !== AIHUB_ENVIRONMENT.production) {
    recordRejected('auth');
    throw userIdentityRequired();
  }

  const idempotencyHeader = request.headers['idempotency-key'];
  const identity = await resolver.resolve({
    organizationId,
    generate: () => {
      // The grading pipeline rejects malformed keys after admission and input checks.
      const key =
        start === 'upload' || OPERATION_CATALOG[start].idempotency === 'none'
          ? undefined
          : normalizeIdempotencyKey(idempotencyHeader);
      if (key === undefined) return `guest_${randomUUID()}`;

      // A generated ID identifies the learner within the Organization's API-key boundary.
      const digest = createHash('sha256')
        .update(JSON.stringify([organizationId, environment, start, key]))
        .digest('hex');
      return `guest_${digest}`;
    },
  });
  if (
    identity.organizationId !== organizationId ||
    identity.mode !== 'declared_id'
  ) {
    recordRejected('auth');
    throw invalidUserIdentity();
  }
  reply().header('X-User-Identity', identity.userId);
  return { ...identity, generated: true };
}

/**
 * The one chain every guard runs on a present `X-User-Identity` header:
 * a non-blank string, resolved against the caller's Organization, and an
 * answer that still names that Organization.
 */
export async function resolveUserIdentity(
  header: unknown,
  organizationId: string,
  resolver: UserIdentityResolverPort,
  budget?: {
    readonly apiKeyId?: string;
    readonly failureBudgetLimit?: number;
  },
): Promise<ResolvedUserIdentity> {
  if (typeof header !== 'string' || header.trim().length === 0) {
    throw invalidUserIdentity();
  }

  const identity = await resolver.resolve({
    value: header,
    organizationId,
    ...budget,
  });
  if (identity.organizationId !== organizationId) {
    recordRejected('auth');
    throw invalidUserIdentity();
  }
  return identity;
}
