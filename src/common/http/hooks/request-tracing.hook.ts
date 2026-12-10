import {
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  context,
  trace,
} from '@opentelemetry/api';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { isHealthProbeRequest } from '@/common/http/request-path';

interface RequestTraceState {
  readonly span: Span;
}

const traces = new WeakMap<object, RequestTraceState>();
export const UNMATCHED_ROUTE = 'unmatched';

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * The trace this request runs inside. Kept on the request rather than in
     * `traces`, which is emptied the moment the span ends, because a consumer
     * reporting after the response — the Request Completion Event — still
     * needs it. Absent when request tracing is not registered.
     */
    aihubTraceId?: string;
  }
}

interface CachedRouteTemplate {
  readonly source: string | undefined;
  readonly template: string;
}

const templatesByRequest = new WeakMap<object, CachedRouteTemplate>();

/**
 * The matched route template, resolved once per request and shared by every
 * hook that needs it. The cached entry is keyed to the route URL it was
 * derived from, so a request re-matched to another route recomputes instead
 * of serving a stale template.
 */
export function routeTemplate(request: FastifyRequest): string {
  const source = request.routeOptions.url;
  const cached = templatesByRequest.get(request);
  if (cached !== undefined && cached.source === source) {
    return cached.template;
  }
  const template = source ?? UNMATCHED_ROUTE;
  templatesByRequest.set(request, { source, template });
  return template;
}

function finishRequest(request: FastifyRequest, statusCode?: number): void {
  const state = traces.get(request.raw);
  if (state === undefined) {
    return;
  }

  traces.delete(request.raw);
  if (statusCode !== undefined) {
    state.span.setAttribute('http.response.status_code', statusCode);
    if (statusCode >= 500) {
      state.span.setStatus({ code: SpanStatusCode.ERROR });
    }
  }
  state.span.end();
}

export function registerRequestTracing(
  instance: FastifyInstance,
  tracer: Tracer,
): void {
  instance.addHook('onRequest', (request, _reply, done) => {
    if (isHealthProbeRequest(request)) {
      done();
      return;
    }

    const route = routeTemplate(request);
    const span = tracer.startSpan(
      `${request.method} ${route}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          'http.request.method': request.method,
          'http.route': route,
          'aihub.request_id': String(request.id),
        },
      },
      context.active(),
    );

    traces.set(request.raw, { span });
    request.aihubTraceId = span.spanContext().traceId;
    const requestContext = trace.setSpan(context.active(), span);
    context.with(requestContext, done);
  });

  instance.addHook('onResponse', (request, reply, done) => {
    finishRequest(request, reply.statusCode);
    done();
  });

  instance.addHook('onRequestAbort', (request, done) => {
    const state = traces.get(request.raw);
    state?.span.setAttribute('aihub.request_aborted', true);
    finishRequest(request);
    done();
  });

  instance.addHook('onTimeout', (request, _reply, done) => {
    const state = traces.get(request.raw);
    state?.span.setAttribute('aihub.request_timed_out', true);
    state?.span.setStatus({ code: SpanStatusCode.ERROR });
    finishRequest(request);
    done();
  });
}
