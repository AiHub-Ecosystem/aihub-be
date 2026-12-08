import { File } from 'node:buffer';
import { lookup as systemDnsLookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { context } from '@opentelemetry/api';

import {
  type Dispatcher,
  Pool,
  FormData as UndiciFormData,
} from 'undici/index.js';

import {
  AppError,
  internalError,
  timeoutError,
} from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type DownstreamPoolQueuedSample,
  setDownstreamPoolQueuedSource,
} from '@/common/observability/metrics/metrics';
import { createTraceContextHeaders } from '@/common/observability/tracing/inbound-trace-context-propagator';
import { contractViolation } from '@/downstream/contract-violation';
import type {
  DownstreamId,
  DownstreamMultipartBody,
  DownstreamRequest,
  InternalAIServiceResponse,
} from '@/downstream/downstream.types';
import {
  DISPATCH_FAIR_SHARE_POLICY,
  DispatchFairShare,
  type DispatchSlots,
  fairShareRefusal,
} from '@/modules/gateway/dispatch/application/policy/dispatch-fair-share';
import {
  type DownstreamConcurrencySample,
  recordDownstreamLimitDropped,
  recordFairQueueWait,
  setFairQueueDepthSource,
} from '@/modules/gateway/dispatch/infrastructure/protection/downstream-concurrency-metrics';
import {
  Gradient2ConcurrencyLimiter,
  type Gradient2Config,
} from '@/modules/gateway/dispatch/infrastructure/protection/gradient2-concurrency-limiter';
import { createCachingDnsLookup } from './downstream-dns-cache';

export type DownstreamTarget = DownstreamId | 'ai-writing-practice-preview';

export interface DownstreamHttpRequestOptions {
  readonly authorization?: string;
  readonly downstream?: DownstreamTarget;
  readonly requestId: string;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  /** Whose AI Service Dispatch Fair Share the dispatch draws on; none shares one bucket. */
  readonly organizationId?: string;
  readonly environment?: string;
  /**
   * The most response body to read. The dispatcher passes the operation's own
   * limit; a caller that names none gets the default, so no read is unbounded.
   */
  readonly maxResponseBytes?: number;
  readonly onResponseReceived?: (statusCode: number) => void;
}

export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

type DownstreamBaseUrls =
  | string
  | Readonly<Partial<Record<DownstreamTarget, string>>>;
type DownstreamHeaders = Readonly<
  Partial<Record<DownstreamTarget, Readonly<Record<string, string>>>>
>;

// The undici Pool cap stays a hard socket/stream ceiling; the per-origin
// Gradient2 limit is the adaptive admission signal that usually refuses
// excess work well before the Pool queues it (#1590, ADR-0185).
export const MAX_CONCURRENT_REQUESTS_PER_ORIGIN = 20;

const definitelyNotDispatched = new WeakSet<AppError>();
const retryablePreSendConnectionFailures = new WeakSet<AppError>();
const downstreamPools = new Map<string, Set<Pool>>();

setDownstreamPoolQueuedSource(() => {
  const samples: DownstreamPoolQueuedSample[] = [];
  for (const [origin, pools] of downstreamPools) {
    let queued = 0;
    for (const pool of pools) {
      if (pool.destroyed) {
        pools.delete(pool);
        continue;
      }
      queued += pool.stats.queued;
    }
    if (pools.size === 0) {
      downstreamPools.delete(origin);
    } else {
      samples.push({ origin, queued });
    }
  }
  return samples;
});

export function isDefinitelyNotDispatched(error: unknown): boolean {
  return error instanceof AppError && definitelyNotDispatched.has(error);
}

export function isRetryablePreSendConnectionFailure(error: unknown): boolean {
  return (
    error instanceof AppError && retryablePreSendConnectionFailures.has(error)
  );
}

export function markNotDispatched(error: AppError): AppError {
  definitelyNotDispatched.add(error);
  return error;
}

function markRetryablePreSendConnectionFailure(error: AppError): AppError {
  definitelyNotDispatched.add(error);
  retryablePreSendConnectionFailures.add(error);
  return error;
}

function configurationError(reason: string): AppError {
  return markNotDispatched(
    new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Downstream HTTP client is not configured',
      retryable: false,
      cause: internalError(reason),
    }),
  );
}

function transportError(error: unknown, signalAborted = false): AppError {
  const name = errorName(error);
  const code = errorCode(error);
  const preSendConnectionFailure =
    !signalAborted &&
    [
      'UND_ERR_CONNECT_TIMEOUT',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
    ].includes(code);

  const timeout =
    signalAborted ||
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT';
  const mapped = preSendConnectionFailure
    ? new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        cause: error,
      })
    : timeout
      ? timeoutError(error)
      : new AppError({
          code: 'AI_SERVICE_UNAVAILABLE',
          message: 'AI service is temporarily unavailable',
          retryable: true,
          cause: error,
        });

  return preSendConnectionFailure
    ? markRetryablePreSendConnectionFailure(mapped)
    : mapped;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : '';
}

function errorCode(error: unknown): string {
  return isRecord(error) && 'code' in error ? String(error['code']) : '';
}

function withoutTraceContextHeaders(
  source: object | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(source ?? {})) {
    if (
      typeof value === 'string' &&
      !['traceparent', 'tracestate', 'baggage'].includes(key.toLowerCase())
    ) {
      headers[key] = value;
    }
  }
  return headers;
}

function aiServiceRequestHeaders(
  requestHeaders: DownstreamRequest['headers'] | undefined,
  authorization: string | undefined,
  contentType: string | undefined,
  requestId: string,
  deadlineMs: number,
  configuredHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...createTraceContextHeaders(context.active()),
    ...withoutTraceContextHeaders(requestHeaders),
    ...(authorization === undefined ? {} : { authorization }),
    ...(contentType === undefined ? {} : { 'content-type': contentType }),
    'x-request-id': requestId,
    'x-request-deadline': String(deadlineMs),
    // Configured credentials are applied last so an adapter cannot replace
    // the per-service credential header AIHUB owns (#1866).
    ...withoutTraceContextHeaders(configuredHeaders),
  };
  return headers;
}

function isTransportFailure(error: unknown): boolean {
  const name = errorName(error);
  const code = errorCode(error);
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code.startsWith('UND_ERR_') ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT'
  );
}

function normalizeHeaders(
  headers: ResponseHeaders,
): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }

    normalized[name.toLowerCase()] = Array.isArray(value)
      ? value.join(', ')
      : value;
  }

  return normalized;
}

/**
 * Reads a response body as JSON, counting the bytes as they arrive. Past the
 * limit the body is destroyed, which cancels the stream and frees its
 * connection, before an oversized value is allocated. The limit applies to the
 * bytes on the wire: the client does not ask for or decode a content encoding,
 * so those are also the bytes that become the JSON text (#377).
 */
async function readJsonWithin(
  body: AsyncIterable<unknown> & { destroy(): unknown },
  maxBytes: number,
): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let received = 0;
  for await (const chunk of body) {
    const bytes =
      chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk));
    received += bytes.byteLength;
    if (received > maxBytes) {
      body.destroy();
      throw contractViolation(
        `response body exceeds the ${maxBytes} byte limit`,
      );
    }
    chunks.push(bytes);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

export class DownstreamHttpClient {
  private readonly dispatchers = new Map<string, Dispatcher>();
  private readonly inFlightByOrigin = new Map<string, number>();
  private readonly concurrencyLimiter: Gradient2ConcurrencyLimiter;
  private readonly fairShare = new DispatchFairShare();
  private readonly dnsLookup: LookupFunction;

  constructor(
    private readonly baseUrls: DownstreamBaseUrls,
    private readonly sharedDispatcher?: Dispatcher,
    private readonly configuredHeaders: DownstreamHeaders = {},
    concurrencyConfig?: Gradient2Config,
    dnsLookup?: LookupFunction,
  ) {
    this.concurrencyLimiter = new Gradient2ConcurrencyLimiter(
      concurrencyConfig,
    );
    this.dnsLookup = createCachingDnsLookup(dnsLookup ?? systemDnsLookup);
    setFairQueueDepthSource(() => this.fairShare.depth());
  }

  async request(
    request: DownstreamRequest,
    options: DownstreamHttpRequestOptions,
  ): Promise<InternalAIServiceResponse<unknown>> {
    const downstream = options.downstream ?? 'ai-writing';
    const base = this.parseBaseUrl(downstream);

    if (!request.path.startsWith('/') || request.path.startsWith('//')) {
      throw configurationError(
        'downstream paths must be relative to the configured origin',
      );
    }

    if (request.method === 'GET' && request.body !== undefined) {
      throw configurationError('downstream GET requests cannot have a body');
    }

    const url = new URL(request.path, base);
    if (url.origin !== base.origin) {
      throw configurationError('downstream path changed the configured origin');
    }

    let body: Dispatcher.RequestOptions['body'];
    if (request.body !== undefined) {
      body = toRequestBody(request.body);
      if (body === undefined) {
        throw configurationError('downstream body is not serializable');
      }
    }

    const environment = options.environment ?? 'unknown';
    const waitStartedAt = performance.now();
    const acquired = this.fairShare.acquire({
      origin: base.origin,
      organizationId: options.organizationId,
      environment,
      maxWaitMs: Math.min(
        DISPATCH_FAIR_SHARE_POLICY.maxWaitMs,
        options.deadlineMs,
      ),
      signal: options.signal,
      slots: this.slotsFor(base.origin),
    });
    const outcome = typeof acquired === 'string' ? acquired : await acquired;
    const waitedMs =
      typeof acquired === 'string' ? 0 : performance.now() - waitStartedAt;
    recordFairQueueWait(base.origin, environment, waitedMs / 1000);
    if (outcome !== 'admitted') {
      if (outcome === 'saturated') recordDownstreamLimitDropped(base.origin);
      throw markNotDispatched(fairShareRefusal(outcome));
    }
    // The AI service is told only the time the wait left over.
    const deadlineMs = Math.max(1, Math.ceil(options.deadlineMs - waitedMs));

    const startedAt = performance.now();
    try {
      let response: Dispatcher.ResponseData;
      try {
        const headers = aiServiceRequestHeaders(
          request.headers,
          options.authorization,
          request.method === 'GET' || isMultipartBody(request.body)
            ? undefined
            : (request.contentType ?? 'application/json'),
          options.requestId,
          deadlineMs,
          this.configuredHeaders[downstream],
        );
        const requestOptions: Dispatcher.RequestOptions = {
          origin: base.origin,
          path: `${url.pathname}${url.search}`,
          method: request.method,
          headers,
          signal: options.signal,
          headersTimeout: deadlineMs,
          bodyTimeout: deadlineMs,
        };
        if (body !== undefined) {
          requestOptions.body = body;
        }
        response = await this.getDispatcher(base).request(requestOptions);
      } catch (error) {
        throw transportError(error, options.signal.aborted);
      }
      options.onResponseReceived?.(response.statusCode);

      const headers = normalizeHeaders(response.headers);
      const maxResponseBytes =
        options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
      if (Number(headers['content-length']) > maxResponseBytes) {
        response.body.destroy();
        throw contractViolation(
          `response body exceeds the ${maxResponseBytes} byte limit`,
        );
      }

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonWithin(response.body, maxResponseBytes);
      } catch (error) {
        // An oversized body is a contract violation on any status.
        if (error instanceof AppError) throw error;
        if (options.signal.aborted || isTransportFailure(error)) {
          throw transportError(error, options.signal.aborted);
        }
        if (response.statusCode >= 400) {
          parsedBody = undefined;
        } else {
          throw contractViolation(undefined, error);
        }
      }

      return {
        status: response.statusCode,
        headers,
        body: parsedBody,
      };
    } finally {
      this.concurrencyLimiter.release(
        base.origin,
        Math.max(0, performance.now() - startedAt),
        this.fairShare.consumeDemand(base.origin),
      );
      const remaining = (this.inFlightByOrigin.get(base.origin) ?? 1) - 1;
      if (remaining === 0) {
        this.inFlightByOrigin.delete(base.origin);
      } else {
        this.inFlightByOrigin.set(base.origin, remaining);
      }
      // After the slot is back, so freed capacity reaches the next waiter.
      this.fairShare.release(base.origin, options.organizationId);
    }
  }

  /**
   * The hard ceiling is checked here as well as the adaptive limit, and the
   * slot is counted at once, so waiters admitted together cannot overshoot it.
   */
  private slotsFor(origin: string): DispatchSlots {
    return {
      limit: () => this.concurrencyLimiter.limitOf(origin),
      tryTake: () => {
        const inFlight = this.inFlightByOrigin.get(origin) ?? 0;
        if (
          inFlight >= MAX_CONCURRENT_REQUESTS_PER_ORIGIN ||
          !this.concurrencyLimiter.tryAcquire(origin, false)
        ) {
          return false;
        }
        this.inFlightByOrigin.set(origin, inFlight + 1);
        return true;
      },
    };
  }

  /**
   * The live adaptive capacity per origin. Read by the shedding governor: the
   * adaptive `limit` remains the target, while `sheddingDenominator` coordinates
   * single-Organization drain across a downshift with Fair Share.
   */
  concurrencySnapshot(): readonly DownstreamConcurrencySample[] {
    return this.concurrencyLimiter.snapshot().map((sample) => ({
      ...sample,
      sheddingDenominator: this.fairShare.sheddingDenominator(
        sample.origin,
        sample.limit,
      ),
    }));
  }

  async close(): Promise<void> {
    if (this.sharedDispatcher !== undefined) {
      await this.sharedDispatcher.close();
      return;
    }

    await Promise.all(
      [...this.dispatchers.entries()].map(async ([origin, dispatcher]) => {
        await dispatcher.close();
        if (dispatcher instanceof Pool) {
          const pools = downstreamPools.get(origin);
          pools?.delete(dispatcher);
          if (pools?.size === 0) downstreamPools.delete(origin);
        }
      }),
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  private getDispatcher(base: URL): Dispatcher {
    if (this.sharedDispatcher !== undefined) {
      return this.sharedDispatcher;
    }

    const existing = this.dispatchers.get(base.origin);
    if (existing !== undefined) {
      return existing;
    }

    // This limit preserves HTTP/1.1 capacity and caps multiplexed HTTP/2 streams.
    //
    // `keepAliveTimeout` was 10s, which expires a socket inside the bursts
    // this gateway sees: production traffic runs around one request a minute
    // for an hour and then stops for hours, so the next request of a burst
    // was paying a fresh TCP and TLS handshake. `keepAliveMaxTimeout` stays
    // below the ceiling a provider can ask for.
    const dispatcher = new Pool(base.origin, {
      allowH2: true,
      connections: MAX_CONCURRENT_REQUESTS_PER_ORIGIN,
      keepAliveTimeout: 300_000,
      keepAliveMaxTimeout: 600_000,
      // #2144: resolve each new connection from the 60-second DNS cache
      // instead of a libuv thread-pool lookup per connection.
      connect: { lookup: this.dnsLookup },
    });
    this.dispatchers.set(base.origin, dispatcher);
    const pools = downstreamPools.get(base.origin) ?? new Set<Pool>();
    pools.add(dispatcher);
    downstreamPools.set(base.origin, pools);
    return dispatcher;
  }

  private parseBaseUrl(downstream: DownstreamTarget): URL {
    const baseUrl =
      typeof this.baseUrls === 'string'
        ? this.baseUrls
        : (this.baseUrls[downstream] ?? '');

    if (baseUrl.trim().length === 0) {
      throw configurationError(`URL for ${downstream} is missing`);
    }

    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw configurationError(`URL for ${downstream} is invalid`);
    }

    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.pathname !== '/' ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      throw configurationError(`URL for ${downstream} must be an origin`);
    }

    return url;
  }
}

function isMultipartBody(value: unknown): value is DownstreamMultipartBody {
  return isRecord(value) && 'kind' in value && value['kind'] === 'multipart';
}

function toRequestBody(
  value: unknown,
): Dispatcher.RequestOptions['body'] | undefined {
  if (isMultipartBody(value)) {
    const form = new UndiciFormData();
    form.set(
      value.file.fieldName,
      // A File built from a Blob references its data; it does not copy it.
      new File([value.file.blob], value.file.filename, {
        type: value.file.contentType,
      }),
      value.file.filename,
    );
    for (const [name, fieldValue] of Object.entries(value.fields)) {
      form.set(name, fieldValue);
    }
    return form;
  }

  return JSON.stringify(value);
}
type ResponseHeaders = Record<string, string | string[] | undefined>;
