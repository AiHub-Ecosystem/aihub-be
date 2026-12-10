import type { FastifyRequest } from 'fastify';

/**
 * A minimal FastifyRequest carrying only the transport headers, parsed
 * cookies, and query a credential-transport check reads. Fastify's parsed
 * `cookies` keeps one value per name; the raw header is what shows a second
 * cookie of the same name planted by a sibling subdomain.
 */
export function fakeFastifyRequest(input: {
  readonly cookieHeader?: string;
  readonly cookies?: Record<string, string>;
  readonly authorization?: string;
  readonly query?: Record<string, string>;
}): FastifyRequest {
  return {
    headers: {
      ...(input.cookieHeader === undefined
        ? {}
        : { cookie: input.cookieHeader }),
      ...(input.authorization === undefined
        ? {}
        : { authorization: input.authorization }),
    },
    cookies: input.cookies ?? {},
    query: input.query ?? {},
  } as unknown as FastifyRequest;
}
