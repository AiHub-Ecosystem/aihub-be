import { lookup as systemDnsLookup } from 'node:dns';
import type { LookupFunction } from 'node:net';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';

import type { OnApplicationShutdown } from '@nestjs/common';
import { type Dispatcher, Pool } from 'undici/index.js';

import {
  AppError,
  internalError,
  timeoutError,
} from '@/common/errors/app-error';
import {
  type DownstreamPoolQueuedSample,
  setDownstreamPoolQueuedSource,
} from '@/common/observability/metrics/metrics';
import { contractViolation } from '@/downstream/contract-violation';
import type {
  DownstreamErrorHint,
  DownstreamId,
  DownstreamRequest,
  InternalAIServiceResponse,
} from '@/downstream/downstream.types';
import type {
  AiServiceRecoveryGateOutcome,
  AiServiceRecoveryGatePermit,
  AiServiceRecoveryGatePort,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import {
  recoveryOutcomeForFailure,
  recoveryOutcomeForResponse,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-outcome';
import {
  DISPATCH_FAIR_SHARE_POLICY,
  DispatchFairShare,
  type DispatchSlots,
  fairShareRefusal,
} from '@/modules/gateway/dispatch/application/policy/dispatch-fair-share';
import { recoveryRampRefusal } from '@/modules/gateway/dispatch/application/policy/local-admission-refusal';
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
import {
  configurationError,
  isProviderTimeout,
  isTransportFailure,
  markNotDispatched,
  transportError,
} from './downstream-http-errors';
import {
  aiServiceRequestHeaders,
  isMultipartBody,
  normalizeHeaders,
  readJsonWithin,
  toRequestBody,
} from './downstream-http-support';

export {
  isDefinitelyNotDispatched,
  isRetryablePreSendConnectionFailure,
  markNotDispatched,
} from './downstream-http-errors';

export type DownstreamTarget = DownstreamId | 'ai-writing-practice-preview';

export interface DownstreamHttpRequestOptions {
  readonly authorization?: string;
  readonly downstream?: DownstreamTarget;
  readonly requestId: string;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  /** Whose AI Service Dispatch Fair Share the dispatch draws on; none shares one bucket. */
  readonly organizationId?: string;
  readonly environment?: AihubEnvironment;
  /**
   * The most response body to read. The dispatcher passes the operation's own
   * limit; a caller that names none gets the default, so no read is unbounded.
   */
  readonly maxResponseBytes?: number;
  /** Runs once the request holds a slot, right before it leaves. */
  readonly onBeforeSend?: () => Promise<void>;
  readonly onResponseReceived?: (statusCode: number) => void;
  /** The adapter's provider-error classifier, for recovery accounting. */
  readonly parseError?: (
    status: number,
    body: unknown,
  ) => DownstreamErrorHint | undefined;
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
export class DownstreamHttpClient implements OnApplicationShutdown {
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
    private readonly recoveryGate?: AiServiceRecoveryGatePort,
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
    let deadlineMs = Math.max(1, Math.ceil(options.deadlineMs - waitedMs));

    let startedAt = performance.now();
    const recoveryPool =
      downstream === 'ai-writing' || downstream === 'ai-speaking'
        ? downstream
        : undefined;
    const recoveryGate =
      recoveryPool === undefined ? undefined : this.recoveryGate;
    let gatePermit: AiServiceRecoveryGatePermit | undefined;
    let dispatched = false;
    let responseStatus: number | undefined;
    let sampleRttMs: number | undefined;
    let recoveryOutcome: AiServiceRecoveryGateOutcome | undefined;
    let response: InternalAIServiceResponse<unknown> | undefined;
    let failure: unknown;
    let failed = false;
    try {
      const permit = await this.acquireRecoveryPermit(
        recoveryPool,
        recoveryGate,
        options,
        waitedMs,
      );
      if (permit !== undefined) {
        gatePermit = permit.permit;
        deadlineMs = permit.deadlineMs;
      }
      if (options.onBeforeSend !== undefined) {
        await options.onBeforeSend();
      }
      // The adaptive limit learns from the AI Service's time alone.
      startedAt = performance.now();
      let received: Dispatcher.ResponseData;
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
        dispatched = true;
        received = await this.getDispatcher(base).request(requestOptions);
      } catch (error) {
        throw transportError(error, options.signal.aborted);
      }
      responseStatus = received.statusCode;
      options.onResponseReceived?.(received.statusCode);

      const read = await this.readResponse(received, options, startedAt);
      sampleRttMs = read.rttMs;
      const providerErrorCode =
        gatePermit !== undefined &&
        (received.statusCode < 200 || received.statusCode >= 300)
          ? options.parseError?.(received.statusCode, read.response.body)?.code
          : undefined;
      recoveryOutcome = recoveryOutcomeForResponse(
        received.statusCode,
        providerErrorCode,
      );
      response = read.response;
    } catch (error) {
      if (!dispatched && typeof error === 'object' && error !== null) {
        markNotDispatched(error);
      }
      if (dispatched) sampleRttMs = Math.max(0, performance.now() - startedAt);
      if (
        dispatched &&
        recoveryGate !== undefined &&
        gatePermit !== undefined
      ) {
        recoveryOutcome = recoveryOutcomeForFailure(error, {
          providerTimeout: isProviderTimeout(error, options.signal),
          responseStatus,
        });
      }
      failure = error;
      failed = true;
    } finally {
      this.concurrencyLimiter.release(
        base.origin,
        sampleRttMs,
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
    // The slot is back before the shared bookkeeping round trip; the RTT
    // sample above excludes it.
    await this.reportRecoveryOutcome(recoveryGate, gatePermit, recoveryOutcome);
    if (failed) throw failure;
    if (response === undefined) {
      throw internalError(
        'downstream response was neither returned nor thrown',
      );
    }
    return response;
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
   * adaptive `limit` remains the target, `starvedWaits` starts shedding, and
   * `sheddingDenominator` judges its recovery across a downshift.
   */
  concurrencySnapshot(): readonly DownstreamConcurrencySample[] {
    return this.concurrencyLimiter.snapshot().map((sample) => ({
      ...sample,
      sheddingDenominator: this.fairShare.sheddingDenominator(
        sample.origin,
        sample.limit,
      ),
      starvedWaits: this.fairShare.starvedWaits(sample.origin),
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

  async onApplicationShutdown(): Promise<void> {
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

  private async acquireRecoveryPermit(
    recoveryPool: 'ai-writing' | 'ai-speaking' | undefined,
    recoveryGate: AiServiceRecoveryGatePort | undefined,
    options: DownstreamHttpRequestOptions,
    waitedMs: number,
  ): Promise<
    | {
        readonly permit: AiServiceRecoveryGatePermit;
        readonly deadlineMs: number;
      }
    | undefined
  > {
    if (
      recoveryPool === undefined ||
      recoveryGate?.isEnabled(recoveryPool) !== true
    ) {
      return undefined;
    }
    const gateStartedAt = performance.now();
    const decision = await recoveryGate.acquire(recoveryPool);
    const gateWaitedMs = performance.now() - gateStartedAt;
    if (!decision.allowed) {
      throw markNotDispatched(recoveryRampRefusal(decision.retryAfterMs));
    }
    const remainingMs = options.deadlineMs - waitedMs - gateWaitedMs;
    // The permit is already spent; stop before anything is marked as
    // dispatched if the wait consumed the request's remaining budget.
    if (options.signal.aborted || remainingMs <= 0) {
      throw markNotDispatched(timeoutError(options.signal.reason));
    }
    return {
      permit: decision.permit,
      deadlineMs: Math.max(1, Math.ceil(remainingMs)),
    };
  }

  private async readResponse(
    received: Dispatcher.ResponseData,
    options: DownstreamHttpRequestOptions,
    startedAt: number,
  ): Promise<{
    readonly response: InternalAIServiceResponse<unknown>;
    readonly rttMs: number;
  }> {
    const headers = normalizeHeaders(received.headers);
    const maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    if (Number(headers['content-length']) > maxResponseBytes) {
      received.body.destroy();
      throw contractViolation(
        `response body exceeds the ${maxResponseBytes} byte limit`,
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonWithin(received.body, maxResponseBytes);
    } catch (error) {
      // An oversized body is a contract violation on any status.
      if (error instanceof AppError) throw error;
      if (options.signal.aborted || isTransportFailure(error)) {
        throw transportError(error, options.signal.aborted);
      }
      if (received.statusCode >= 400) {
        parsedBody = undefined;
      } else {
        throw contractViolation(undefined, error);
      }
    }
    return {
      response: {
        status: received.statusCode,
        headers,
        body: parsedBody,
      },
      rttMs: Math.max(0, performance.now() - startedAt),
    };
  }

  private async reportRecoveryOutcome(
    gate: AiServiceRecoveryGatePort | undefined,
    permit: AiServiceRecoveryGatePermit | undefined,
    outcome: AiServiceRecoveryGateOutcome | undefined,
  ): Promise<void> {
    if (gate === undefined || permit === undefined || outcome === undefined) {
      return;
    }
    try {
      await gate.reportOutcome(permit, outcome);
    } catch {
      // Reporting is bookkeeping after a dispatch; it cannot replace its result.
    }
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
