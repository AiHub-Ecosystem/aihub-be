import type { PublicRouteDef } from '@/catalog/public-routes';

/** Internal Writing iframe session endpoints stay outside the Public API contract. */
export const WRITING_EMBED_SESSION_ROUTES = {
  exercise: {
    method: 'GET',
    path: '/embed/writing-micro/v1/session/exercise',
    callerAuth: 'bearer',
    cacheControl: { value: 'no-store' },
  },
} as const satisfies Record<
  string,
  Pick<PublicRouteDef, 'method' | 'path' | 'callerAuth' | 'cacheControl'>
>;
