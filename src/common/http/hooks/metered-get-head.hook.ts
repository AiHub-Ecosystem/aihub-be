import type { FastifyInstance } from 'fastify';

import { meteredGetPaths } from '@/catalog/operations/operation-catalog';

/**
 * Fastify creates an implicit `HEAD` route for every `GET` and `onRoute`
 * cannot turn it off. Refuse `HEAD` for model-metered `GET` operations before
 * body parsing and authentication so a probe cannot spend quota or call a model
 * (ADR-0293). Matches the route the router resolved, not the raw URL, so a
 * percent-encoded spelling is refused identically.
 */
export function registerMeteredGetHeadGuard(
  instance: FastifyInstance,
  paths: ReadonlySet<string> = meteredGetPaths(),
): void {
  instance.addHook('onRequest', (request, reply, done) => {
    if (
      request.method === 'HEAD' &&
      paths.has(request.routeOptions.url ?? '')
    ) {
      reply.callNotFound();
      return;
    }
    done();
  });
}
