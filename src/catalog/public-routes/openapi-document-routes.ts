import type { PublicRouteDef } from '@/catalog/public-routes';

/** Documentation endpoints sit outside the versioned Public API contract. */
export const OPENAPI_DOCUMENT_ROUTES = {
  latest: {
    method: 'GET',
    path: '/openapi.json',
    callerAuth: 'bearer',
    cacheControl: { value: 'no-store' },
  },
  versioned: {
    method: 'GET',
    path: '/openapi/:document',
    callerAuth: 'bearer',
    cacheControl: { value: 'no-store' },
  },
} as const satisfies Record<
  string,
  Pick<PublicRouteDef, 'method' | 'path' | 'callerAuth' | 'cacheControl'>
>;
