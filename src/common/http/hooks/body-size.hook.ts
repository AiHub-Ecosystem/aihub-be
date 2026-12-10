import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { matchesPathTemplate } from '@/catalog/operations/path-template';
import type { ErrorCode } from '@/common/errors/error-code';
import { createErrorEnvelope } from '@/common/errors/error-envelope';
import { recordRequestFailure } from '@/common/http/request-failure.recorder';
import { pathnameOf, requestPathname } from '@/common/http/request-path';
import { isRequestId } from '@/common/request-context/request-id';
import { markRequestAdmission } from './request-timing.hook';

/**
 * POST path -> per-operation body limit, built once from the catalog. Path
 * parameters match their Fastify and request path forms.
 */
const BODY_LIMIT_OPERATIONS = Object.values(OPERATION_CATALOG).filter(
  (operation) => operation.method === 'POST',
);
const MAX_BODY_BYTES_BY_PATH: ReadonlyMap<string, number> = new Map(
  BODY_LIMIT_OPERATIONS.map((operation) => [
    operation.path,
    operation.maxBodyBytes,
  ]),
);

interface OnRequestParams {
  readonly url: string;
  readonly method: string;
  readonly id: unknown;
  readonly raw: unknown;
  aihubFailureCode?: ErrorCode;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

interface OnRequestReply {
  code(statusCode: number): { send(payload: unknown): void };
}

interface OnRouteParams {
  readonly url?: string;
  readonly method?: string | readonly string[];
  bodyLimit?: number;
}

/**
 * Structural rather than the `fastify` package's own `FastifyInstance` type.
 * `@nestjs/platform-fastify` pins its own exact fastify version as a direct
 * dependency, separate from this project's own `fastify` range, so the two
 * resolve to different (structurally identical, nominally distinct) copies
 * in the dependency tree. A structural interface sidesteps that entirely:
 * whichever copy Nest hands back at the call site satisfies this shape.
 */
export interface HookableFastifyInstance {
  addHook(name: 'onRoute', handler: (route: OnRouteParams) => void): void;
  addHook(
    name: 'onRequest',
    handler: (
      request: OnRequestParams,
      reply: OnRequestReply,
      done: () => void,
    ) => void,
  ): void;
}

/**
 * Rejects an oversized body before Fastify buffers it into memory, using the
 * operation's own `maxBodyBytes` rather than the process-wide ceiling.
 *
 * Registered as a raw `onRequest` hook — the earliest stage in Fastify's
 * lifecycle, running before body parsing — rather than checked in a Nest
 * guard or controller, both of which only run after the full body has
 * already been read and parsed. A Nest-level check on the parsed object
 * (e.g. re-serialising it to measure size) is too late to protect memory and
 * measures the wrong thing besides: the re-serialised size is not the number
 * of bytes that came in over the wire.
 *
 * The matching route also receives Fastify's native per-route `bodyLimit`, so
 * chunked requests are capped while Fastify reads the stream rather than only
 * when a client declares an oversized `Content-Length`.
 */
export function registerBodySizeGuard(instance: HookableFastifyInstance): void {
  instance.addHook('onRoute', (route) => {
    const routePath =
      route.url === undefined ? undefined : pathnameOf(route.url);
    const limit =
      routePath === undefined
        ? undefined
        : (MAX_BODY_BYTES_BY_PATH.get(routePath) ??
          BODY_LIMIT_OPERATIONS.find((operation) =>
            matchesPathTemplate(operation.path, routePath),
          )?.maxBodyBytes);
    const methods = Array.isArray(route.method) ? route.method : [route.method];

    if (limit !== undefined && methods.includes('POST')) {
      route.bodyLimit = limit;
    }
  });

  instance.addHook('onRequest', (request, reply, done) => {
    const requestPath = requestPathname(request);
    const limit =
      request.method === 'POST'
        ? (MAX_BODY_BYTES_BY_PATH.get(requestPath) ??
          BODY_LIMIT_OPERATIONS.find((operation) =>
            matchesPathTemplate(operation.path, requestPath),
          )?.maxBodyBytes)
        : undefined;

    if (limit === undefined) {
      done();
      return;
    }

    const header = request.headers['content-length'];
    const declaredBytes =
      typeof header === 'string' ? Number(header) : Number.NaN;

    if (Number.isFinite(declaredBytes) && declaredBytes > limit) {
      const requestId = isRequestId(request.id) ? request.id : 'unknown';
      markRequestAdmission(request.raw);
      // This reply never reaches the exception filter, so the rejection records
      // its own public error code for the Request Completion Event.
      recordRequestFailure(request, 'PAYLOAD_TOO_LARGE');
      reply.code(413).send(
        createErrorEnvelope({
          code: 'PAYLOAD_TOO_LARGE',
          message: 'Request body is too large',
          requestId,
          retryable: false,
        }),
      );
      return;
    }

    done();
  });
}
