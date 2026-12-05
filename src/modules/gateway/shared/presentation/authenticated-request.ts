import type { FastifyRequest } from 'fastify';

import type {
  AuthenticatedApiKey,
  ResolvedUserIdentity,
} from '@/modules/gateway/graded-request/application/graded-pipeline.port';

/**
 * The request shape Gateway reads. Identity satisfies these fields; Gateway
 * owns the declaration so no file in this module imports Identity (#2056).
 */
export type AuthenticatedRequest = FastifyRequest & {
  readonly aihubAuth?: AuthenticatedApiKey;
  readonly aihubIdentity?: ResolvedUserIdentity;
};
