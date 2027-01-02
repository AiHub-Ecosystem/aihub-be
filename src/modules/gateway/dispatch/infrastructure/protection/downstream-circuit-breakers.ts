import { randomUUID } from 'node:crypto';

import type { OnApplicationShutdown } from '@nestjs/common';
import CircuitBreaker from 'opossum';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import {
  OPERATION_IDS,
  type OperationId,
} from '@/catalog/operations/operation-id';
import { AppError, internalError } from '@/common/errors/app-error';
import { isDownstreamFault } from '@/common/errors/downstream-fault';
import {
  OUTAGE_RETRY_AFTER_MS,
  jitteredRetryAfterMs,
} from '@/common/errors/retry-jitter';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import type {
  AiServiceRecoveryGatePort,
  AiServiceRecoveryPool,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import {
  BREAKER_OPEN_REFUSAL_DIAGNOSTIC,
  isLocalAdmissionRefusal,
} from '@/modules/gateway/dispatch/application/policy/local-admission-refusal';
import {
  isDefinitelyNotDispatched,
  isRetryablePreSendConnectionFailure,
  markNotDispatched,
} from '@/modules/gateway/dispatch/infrastructure/http/downstream-http-errors';
import type { DownstreamTarget } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import {
  WRITING_PRACTICE_PREVIEW_BREAKER,
  setDownstreamBreakerState,
} from './downstream-breaker-metrics';

const WINDOW_MS = 10_000;
export const RESET_TIMEOUT_MS = 30_000;
const ERROR_THRESHOLD_PERCENTAGE = 50;
const VOLUME_THRESHOLD = 20;

type DownstreamAction = () => Promise<InternalAIServiceResponse<unknown>>;

interface BreakerCall {
  readonly action: DownstreamAction;
  readonly generation: number;
  readonly isProbe: boolean;
  readonly fireBucket: { fires: number } | undefined;
  neutral: boolean;
}

class BreakerResult {
  constructor(
    readonly call: BreakerCall,
    readonly response: InternalAIServiceResponse<unknown>,
  ) {}
}

// Opossum only offers success/failure as outcomes. This wrapper carries the
// per-call identity through `fire` so listeners can tell a local refusal or an
// earlier call's late result from the current recovery probe.
class TaggedBreakerError extends Error {
  constructor(
    readonly call: BreakerCall,
    readonly original: unknown,
  ) {
    super('breaker call failed');
    this.name = 'TaggedBreakerError';
  }
}

type OperationBreaker = CircuitBreaker<[call: BreakerCall], BreakerResult>;

interface BreakerEntry {
  readonly operation: OperationId;
  readonly key: string;
  readonly pool: AiServiceRecoveryPool | undefined;
  readonly breaker: OperationBreaker;
  openedAt: number | undefined;
  generation: number;
  probe: BreakerCall | undefined;
  openToken: string | undefined;
  // Opossum 10 keeps its half-open probe slot in a private `pending-close`
  // symbol; a neutral probe refusal must hand the slot back so a later probe
  // can still run.
  readonly pendingCloseSymbol: symbol;
}

function isNeutralFailure(error: unknown): boolean {
  if (isLocalAdmissionRefusal(error)) return true;
  // Anything that never reached dispatcher.request is not a provider result.
  // A pre-send connection failure did reach the provider's network path and
  // remains a provider failure.
  return (
    isDefinitelyNotDispatched(error) &&
    !isRetryablePreSendConnectionFailure(error)
  );
}

function isCircuitFailure(error: unknown, operation: OperationId): boolean {
  if (!(error instanceof AppError)) return false;
  if (isNeutralFailure(error)) return false;
  if (operation === 'speaking.grading' && error.code === 'AUDIO_UNREADABLE') {
    return false;
  }
  if (error.downstreamStatus !== undefined)
    return isDownstreamFault(error.downstreamStatus, error.code);
  return (
    error.code === 'AI_SERVICE_TIMEOUT' ||
    error.code === 'AI_SERVICE_UNAVAILABLE'
  );
}

function isOpenBreakerError(error: unknown): error is Error {
  return (
    error instanceof Error && 'code' in error && error.code === 'EOPENBREAKER'
  );
}

function callOfResult(result: unknown): BreakerCall {
  if (result instanceof BreakerResult) return result.call;
  if (result instanceof TaggedBreakerError) return result.call;
  throw internalError('circuit breaker success carried no call identity');
}

function findPendingCloseSymbol(breaker: OperationBreaker): symbol | undefined {
  return Object.getOwnPropertySymbols(breaker).find(
    (symbol) => symbol.description === 'pending-close',
  );
}

export class DownstreamCircuitBreakers implements OnApplicationShutdown {
  private readonly breakers = new Map<string, BreakerEntry>();
  private gateWork: Promise<void> = Promise.resolve();

  constructor(
    private readonly random: () => number = Math.random,
    private readonly recoveryGate?: AiServiceRecoveryGatePort,
  ) {
    for (const operation of OPERATION_IDS) {
      const entry = this.createEntry(
        operation,
        operation,
        OPERATION_CATALOG[operation].downstream,
      );
      this.breakers.set(entry.key, entry);
    }
  }

  async execute(
    operation: OperationId,
    action: DownstreamAction,
    downstream?: DownstreamTarget,
  ): Promise<InternalAIServiceResponse<unknown>> {
    const key =
      downstream === 'ai-writing-practice-preview'
        ? WRITING_PRACTICE_PREVIEW_BREAKER
        : operation;
    const pool: AiServiceRecoveryPool | undefined =
      downstream === 'ai-writing-practice-preview'
        ? undefined
        : (downstream ?? OPERATION_CATALOG[operation].downstream);
    let entry = this.breakers.get(key);
    if (entry === undefined) {
      entry = this.createEntry(operation, key, pool);
      this.breakers.set(key, entry);
    }

    const refusal = this.admissionRefusal(entry);
    if (refusal !== undefined) throw refusal;

    const isProbe = entry.breaker.halfOpen;
    const call: BreakerCall = {
      action,
      generation: entry.generation,
      isProbe,
      fireBucket: entry.breaker.status.window[0],
      neutral: false,
    };
    if (isProbe) entry.probe = call;
    const generationBefore = entry.generation;

    try {
      const result = await entry.breaker.fire(call);
      if (entry.generation !== generationBefore) await this.gateWork;
      return result.response;
    } catch (error) {
      if (entry.generation !== generationBefore) await this.gateWork;
      if (error instanceof TaggedBreakerError) {
        if (call.isProbe && entry.probe === call) {
          if (call.neutral) this.restorePendingClose(entry);
          entry.probe = undefined;
        }
        throw error.original;
      }
      if (isOpenBreakerError(error)) {
        if (call.fireBucket !== undefined && call.fireBucket.fires > 0) {
          call.fireBucket.fires -= 1;
        }
        if (call.isProbe && entry.probe === call) entry.probe = undefined;
        throw this.admissionRefusal(entry) ?? markNotDispatched(error);
      }
      if (call.isProbe && entry.probe === call) entry.probe = undefined;
      throw error;
    }
  }

  onApplicationShutdown(): void {
    for (const [operation, entry] of this.breakers) {
      entry.breaker.shutdown();
      setDownstreamBreakerState(operation, 0);
    }
  }

  private createEntry(
    operation: OperationId,
    key: string,
    pool: AiServiceRecoveryPool | undefined,
  ): BreakerEntry {
    const breaker = new CircuitBreaker<[call: BreakerCall], BreakerResult>(
      async (call) => {
        try {
          return new BreakerResult(call, await call.action());
        } catch (error) {
          if (isNeutralFailure(error)) call.neutral = true;
          throw new TaggedBreakerError(call, error);
        }
      },
      {
        errorThresholdPercentage: ERROR_THRESHOLD_PERCENTAGE,
        volumeThreshold: VOLUME_THRESHOLD,
        resetTimeout: RESET_TIMEOUT_MS,
        rollingCountTimeout: WINDOW_MS,
        timeout: false,
        errorFilter: (error: unknown, ...args: unknown[]) =>
          this.classifyError(
            this.breakers.get(key),
            operation,
            error,
            args[0] as BreakerCall,
          ),
        name: key,
      },
    );
    const pendingCloseSymbol = findPendingCloseSymbol(breaker);
    if (pendingCloseSymbol === undefined) {
      throw internalError(
        'circuit breaker has no pending-close symbol; Opossum probe fencing cannot work',
      );
    }
    const entry: BreakerEntry = {
      operation,
      key,
      pool,
      breaker,
      openedAt: undefined,
      generation: 0,
      probe: undefined,
      openToken: undefined,
      pendingCloseSymbol,
    };

    // Opossum 10 closes any half-open breaker on every `success` event and
    // counts a filtered error as a success. Replace its accounting listeners
    // so a neutral refusal or a late result from an earlier generation cannot
    // count as recovery evidence or change the breaker's state.
    breaker.removeAllListeners('success');
    breaker.removeAllListeners('failure');
    breaker.on('success', (result: unknown, latency: number) => {
      this.handleSuccess(entry, result, latency);
    });
    breaker.on(
      'failure',
      (error: unknown, latency: number, args: unknown[]) => {
        this.handleFailure(entry, error, latency, args);
      },
    );
    breaker.on('open', () => {
      entry.openedAt = Date.now();
      entry.generation += 1;
      entry.probe = undefined;
      setDownstreamBreakerState(key, 1);
      if (entry.pool !== undefined) {
        const pool = entry.pool;
        entry.openToken ??= randomUUID();
        const token = entry.openToken;
        this.queueGateWork(pool, async (gate) =>
          gate.noteBreakerOpened(pool, token),
        );
      }
    });
    breaker.on('halfOpen', () => {
      entry.openedAt = undefined;
      setDownstreamBreakerState(key, 2);
    });
    breaker.on('close', () => {
      entry.openedAt = undefined;
      entry.generation += 1;
      entry.probe = undefined;
      setDownstreamBreakerState(key, 0);
      if (entry.pool !== undefined && entry.openToken !== undefined) {
        const pool = entry.pool;
        const token = entry.openToken;
        entry.openToken = undefined;
        this.queueGateWork(pool, async (gate) =>
          gate.noteBreakerClosed(pool, token),
        );
      }
    });
    setDownstreamBreakerState(key, 0);
    return entry;
  }

  private classifyError(
    entry: BreakerEntry | undefined,
    operation: OperationId,
    error: unknown,
    call: BreakerCall,
  ): boolean {
    const original =
      error instanceof TaggedBreakerError ? error.original : error;
    if (call.neutral || isNeutralFailure(original)) return true;
    // An earlier generation's failure is recorded by handleSuccess without
    // letting Opossum reopen a half-open breaker or re-open an open one.
    if (entry === undefined || call.generation !== entry.generation) {
      return true;
    }
    return !isCircuitFailure(original, operation);
  }

  private handleSuccess(
    entry: BreakerEntry,
    result: unknown,
    latency: number,
  ): void {
    const call = callOfResult(result);
    const tagged = result instanceof TaggedBreakerError ? result : undefined;
    const original = tagged?.original;
    if (call.neutral || isNeutralFailure(original)) {
      // A locally refused call never reached the provider. Remove its fire so
      // it is not part of the failure-rate denominator, and leave a half-open
      // breaker waiting for an actual probe.
      if (call.fireBucket !== undefined && call.fireBucket.fires > 0) {
        call.fireBucket.fires -= 1;
      }
      if (call.isProbe && entry.probe === call) {
        this.restorePendingClose(entry);
        entry.probe = undefined;
      }
      this.maybeOpenAfterNeutralRefusal(entry);
      return;
    }
    if (tagged !== undefined && isCircuitFailure(original, entry.operation)) {
      // A late failure from an earlier generation still counts as a provider
      // failure, but cannot decide the current breaker state.
      this.incrementBucket(entry, 'failures', latency);
      return;
    }
    this.incrementBucket(entry, 'successes', latency);
    if (
      entry.breaker.halfOpen &&
      call.isProbe &&
      call.generation === entry.generation
    ) {
      entry.breaker.close();
      entry.probe = undefined;
    }
  }

  private handleFailure(
    entry: BreakerEntry,
    error: unknown,
    latency: number,
    args: unknown[],
  ): void {
    const call =
      error instanceof TaggedBreakerError
        ? error.call
        : (args[0] as BreakerCall);
    if (call.neutral || call.generation !== entry.generation) return;
    if (call.isProbe && entry.probe === call) entry.probe = undefined;
    this.incrementBucket(entry, 'failures', latency);
  }

  private incrementBucket(
    entry: BreakerEntry,
    field: 'successes' | 'failures',
    latency: number,
  ): void {
    const bucket = entry.breaker.status.window[0];
    if (bucket === undefined) return;
    bucket[field] += 1;
    bucket.latencyTimes.push(latency || 0);
  }

  private maybeOpenAfterNeutralRefusal(entry: BreakerEntry): void {
    if (!entry.breaker.closed) return;
    const stats = entry.breaker.stats;
    if (
      stats.fires >= VOLUME_THRESHOLD &&
      (stats.failures / stats.fires) * 100 > ERROR_THRESHOLD_PERCENTAGE
    ) {
      entry.breaker.open();
    }
  }

  private admissionRefusal(entry: BreakerEntry): AppError | undefined {
    const breaker = entry.breaker;
    if (!breaker.opened && !(breaker.halfOpen && entry.probe !== undefined)) {
      return undefined;
    }
    const openedAt = entry.openedAt;
    // The cooldown has expired once the probe can run, even if it finishes
    // before this catch.
    const baseWait =
      openedAt === undefined
        ? OUTAGE_RETRY_AFTER_MS
        : Math.max(1, RESET_TIMEOUT_MS - (Date.now() - openedAt));
    return markNotDispatched(
      new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        retryAfterMs: jitteredRetryAfterMs(baseWait, this.random),
        diagnostic: BREAKER_OPEN_REFUSAL_DIAGNOSTIC,
      }),
    );
  }

  private queueGateWork(
    pool: AiServiceRecoveryPool,
    operation: (gate: AiServiceRecoveryGatePort) => Promise<void>,
  ): void {
    const gate = this.recoveryGate;
    if (gate === undefined || !gate.isEnabled(pool)) return;
    this.gateWork = this.gateWork
      .then(async () => operation(gate))
      .catch(() => undefined);
  }

  private restorePendingClose(entry: BreakerEntry): void {
    Reflect.set(entry.breaker, entry.pendingCloseSymbol, true);
  }
}
