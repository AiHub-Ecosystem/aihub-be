import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from 'fastify';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import {
  OPERATION_IDS,
  type OperationId,
} from '@/catalog/operations/operation-id';
import { matchesPathTemplate } from '@/catalog/operations/path-template';
import type { ErrorCode } from '@/common/errors/error-code';
import { clientIpSource } from '@/common/http/client-ip-source';
import {
  requestAdmissionMs,
  requestDurationMs,
} from '@/common/http/hooks/request-timing.hook';
import {
  UNMATCHED_ROUTE,
  routeTemplate,
} from '@/common/http/hooks/request-tracing.hook';
import { isHealthProbeRequest } from '@/common/http/request-path';
import {
  METRICS_ROUTE_PATH,
  recordCompletedRequest,
} from '@/common/observability/metrics/metrics';
import {
  recordGradedAdmission,
  requestGradedCompletionMs,
  requestGradedDimensions,
} from '@/modules/metering/public/graded-request-timing';
import {
  type GradedRequestTiming,
  type MeteringEvidence,
  getMeteringEvidence,
} from '@/modules/metering/usage-recording/application/metering-evidence';
import type { MeteringOutcome } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { requestOutcome } from '@/modules/metering/usage-recording/application/request-outcome';
import {
  criticalJourneyForRequest,
  gradingJobRouteForRequest,
} from './critical-journey';
import { recordCriticalJourneyMetrics } from './critical-journey-metrics';

const COMPLETION_EVENT = 'request_completed';
const OPERATION_BY_ROUTE = new Map<string, OperationId>(
  OPERATION_IDS.map((operationId) => {
    const operation = OPERATION_CATALOG[operationId];
    return [`${operation.method} ${operation.path}`, operationId] as const;
  }),
);

function operationForRoute(
  method: string,
  template: string,
): OperationId | undefined {
  return (
    OPERATION_BY_ROUTE.get(`${method} ${template}`) ??
    OPERATION_IDS.find((operationId) => {
      const operation = OPERATION_CATALOG[operationId];
      return (
        operation.method === method &&
        matchesPathTemplate(operation.path, template)
      );
    })
  );
}

function contentLength(value: unknown): number | undefined {
  const bytes =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : Number.NaN;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
}

/**
 * One response, as the log records it. A field with no value is left out
 * entirely, so a query on it means the request genuinely carried one.
 */
interface RequestCompletionEvent {
  readonly event: typeof COMPLETION_EVENT;
  readonly request_id: string;
  readonly client_ip: string;
  readonly client_ip_source: ReturnType<typeof clientIpSource>;
  readonly method: string;
  readonly route: string;
  readonly http_status: number;
  request_bytes?: number;
  response_bytes?: number;
  readonly idempotent_replay: boolean;
  readonly total_ms: number;
  admission_ms?: number;
  completion_ms?: number;
  readonly outcome: MeteringOutcome;
  error_code?: ErrorCode;
  org_id?: string;
  api_key_id?: string;
  operation?: OperationId;
  environment?: AihubEnvironment;
  identity_mode?: GradedRequestTiming['identityMode'];
  retry_budget?: GradedRequestTiming['retryBudget'];
  trace_id?: string;
}

/**
 * The event is assembled field by field from a fixed allowlist: request,
 * headers, body, query, and error object are never in scope here, so nothing
 * sensitive has a path into the log.
 */
function completionEvent(
  request: FastifyRequest,
  reply: FastifyReply,
): RequestCompletionEvent {
  const evidence = getMeteringEvidence(request);
  const errorCode = request.aihubFailureCode;
  const traceId = request.aihubTraceId;
  const statusCode = reply.statusCode;
  const requestBytes = contentLength(request.headers['content-length']);
  const responseBytes = contentLength(reply.getHeader('content-length'));
  const admissionMs = requestAdmissionMs(request.raw);
  const completionMs = requestGradedCompletionMs(request);
  const dimensions = requestGradedDimensions(request);

  const event: RequestCompletionEvent = {
    event: COMPLETION_EVENT,
    request_id: String(request.id),
    client_ip: request.ip,
    client_ip_source: clientIpSource(request),
    method: request.method,
    route: routeTemplate(request),
    http_status: statusCode,
    idempotent_replay: reply.getHeader('Idempotent-Replay') === 'true',
    // Authenticated requests reuse the Metering value; requests without a
    // record use the same ingress clock directly.
    total_ms:
      evidence?.totalMs ?? requestDurationMs(request.raw, reply.elapsedTime),
    outcome: requestOutcome(statusCode, errorCode, request.aihubLocalRefusal),
  };
  if (requestBytes !== undefined) event.request_bytes = requestBytes;
  if (responseBytes !== undefined) event.response_bytes = responseBytes;
  if (admissionMs !== undefined) event.admission_ms = admissionMs;
  if (completionMs !== undefined) event.completion_ms = completionMs;
  if (errorCode !== undefined) event.error_code = errorCode;
  if (
    request.aihubAuth !== undefined &&
    request.aihubAuth.apiKeyId !== 'local-development'
  ) {
    event.api_key_id = request.aihubAuth.apiKeyId;
  }
  if (evidence !== undefined) {
    event.org_id = evidence.organizationId;
    event.operation = evidence.operation;
    event.environment = evidence.environment;
    if (dimensions !== undefined) {
      event.identity_mode = dimensions.identityMode;
      event.retry_budget = dimensions.retryBudget;
    }
  }
  if (traceId !== undefined) event.trace_id = traceId;
  return event;
}

/**
 * The same completion, as counters. Reads the same evidence as the log line,
 * so a metric and a log line can never disagree about one request.
 *
 * Authenticated graded requests use Metering evidence. A matched catalog
 * operation or grading-job route supplies a bounded label even before auth.
 * All other requests use the fixed sentinel. Labels never use the raw URL.
 */
function recordRequestMetrics(
  request: FastifyRequest,
  reply: FastifyReply,
  totalMs: number,
): void {
  const evidence = getMeteringEvidence(request);
  const template = routeTemplate(request);
  const catalogOperation =
    evidence?.operation ?? operationForRoute(request.method, template);
  const operation =
    catalogOperation ??
    gradingJobRouteForRequest(request.method, template) ??
    UNMATCHED_ROUTE;

  const outcome = requestOutcome(
    reply.statusCode,
    request.aihubFailureCode,
    request.aihubLocalRefusal,
  );
  const tokens = evidence === undefined ? undefined : tokensOf(evidence);
  const admissionMs = requestAdmissionMs(request.raw);
  const dimensions = requestGradedDimensions(request);
  const criticalJourney = criticalJourneyForRequest(
    request.method,
    template,
    catalogOperation,
  );

  recordCompletedRequest({
    operation,
    statusCode: reply.statusCode,
    outcome,
    totalMs,
    ...(evidence?.downstreamMs === undefined
      ? {}
      : { downstreamMs: evidence.downstreamMs }),
    ...(tokens === undefined ? {} : { tokens }),
    // Read from the evidence rather than recomputed: the finalizer stamps this
    // after applying every mutation, so it is the status the record was
    // actually written with. Absent when the record was never finalized.
    ...(evidence?.meteringStatus === undefined
      ? {}
      : { meteringStatus: evidence.meteringStatus }),
  });
  recordCriticalJourneyMetrics({
    outcome,
    totalMs,
    ...(evidence?.downstreamMs === undefined
      ? {}
      : { downstreamMs: evidence.downstreamMs }),
    ...(criticalJourney === undefined ? {} : { criticalJourney }),
  });
  if (catalogOperation !== undefined) {
    recordGradedAdmission(catalogOperation, admissionMs, dimensions);
  }
}

/**
 * The downstream reports input, output, and a total, and any one of them may
 * be absent. `total` is authoritative when present; otherwise the reported
 * parts are summed. A downstream that reported neither contributes nothing
 * rather than a fabricated zero, which is what `aihub_tokens_total` would
 * otherwise record as a real zero-token request.
 */
function tokensOf(evidence: MeteringEvidence): number | undefined {
  const usage = evidence.usage;
  if (usage === undefined) {
    return undefined;
  }

  if (usage.totalTokens !== undefined) {
    return usage.totalTokens;
  }

  const parts = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  return parts > 0 ? parts : undefined;
}

/**
 * One event per response, from `onResponse`, which is the one lifecycle point
 * that sees every reply a hook can see: matched routes, 404s, and rejections
 * that happen before Nest does. A request the client abandons never reaches
 * it, so a line always means a response went out.
 *
 * The hook belongs to metering rather than the shared HTTP layer because the
 * Organization, operation, and environment it reports live in Metering
 * evidence, which this module owns (ADR-0061).
 */
export function writeRequestCompletion(
  log: FastifyBaseLogger,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const event = completionEvent(request, reply);
  const isProbe = isHealthProbeRequest(request);

  if (request.url !== METRICS_ROUTE_PATH && !isProbe) {
    // 5xx are errors; throttling and authentication refusals are warnings; other responses are informational.
    const level =
      event.http_status >= 500
        ? 'error'
        : event.http_status === 429 ||
            event.http_status === 401 ||
            event.http_status === 403
          ? 'warn'
          : 'info';
    log[level](event);
  }

  recordRequestMetrics(request, reply, event.total_ms);
}

export function registerRequestCompletionLog(instance: FastifyInstance): void {
  const log = instance.log;

  instance.addHook('onResponse', (request, reply, done) => {
    writeRequestCompletion(log, request, reply);
    done();
  });
}
