import type { OnApplicationShutdown } from '@nestjs/common';
import CircuitBreaker from 'opossum';

import {
  OPERATION_IDS,
  type OperationId,
} from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import { isDownstreamFault } from '@/common/errors/downstream-fault';
import {
  OUTAGE_RETRY_AFTER_MS,
  jitteredRetryAfterMs,
} from '@/common/errors/retry-jitter';
import type { InternalAIServiceResponse } from '@/downstream/downstream.types';
import type { DownstreamTarget } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import {
  WRITING_PRACTICE_PREVIEW_BREAKER,
  setDownstreamBreakerState,
} from './downstream-breaker-metrics';

const WINDOW_MS = 10_000;
const RESET_TIMEOUT_MS = 30_000;

type DownstreamAction = () => Promise<InternalAIServiceResponse<unknown>>;
type OperationBreaker = CircuitBreaker<
  [action: DownstreamAction],
  InternalAIServiceResponse<unknown>
>;

function isCircuitFailure(error: unknown, operation: OperationId): boolean {
  if (!(error instanceof AppError)) return false;
  if (error.diagnostic === 'ai_service:bulkhead_exhausted') return false;
  // A dispatch refused for its fair share never reached the provider.
  if (error.diagnostic === 'dispatch:fair_share_exceeded') return false;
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

function isOpenBreakerError(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && error.code === 'EOPENBREAKER'
  );
}

export class DownstreamCircuitBreakers implements OnApplicationShutdown {
  private readonly breakers: Map<string, OperationBreaker>;
  private readonly openedAt = new Map<string, number>();

  constructor(private readonly random: () => number = Math.random) {
    this.breakers = new Map(
      OPERATION_IDS.map(
        (operation) => [operation, this.createBreaker(operation)] as const,
      ),
    );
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
    let breaker = this.breakers.get(key);
    if (breaker === undefined) {
      breaker = this.createBreaker(operation, key);
      this.breakers.set(key, breaker);
    }

    try {
      return await breaker.fire(action);
    } catch (error) {
      if (!isOpenBreakerError(error)) throw error;
      const openedAt = this.openedAt.get(key);
      // The cooldown has expired once the probe can run, even if it finishes before this catch.
      const baseWait =
        openedAt === undefined
          ? OUTAGE_RETRY_AFTER_MS
          : Math.max(1, RESET_TIMEOUT_MS - (Date.now() - openedAt));
      throw new AppError({
        code: 'AI_SERVICE_UNAVAILABLE',
        message: 'AI service is temporarily unavailable',
        retryable: true,
        retryAfterMs: jitteredRetryAfterMs(baseWait, this.random),
        cause: error,
      });
    }
  }

  onApplicationShutdown(): void {
    for (const [operation, breaker] of this.breakers) {
      breaker.shutdown();
      setDownstreamBreakerState(operation, 0);
    }
    this.openedAt.clear();
  }

  private createBreaker(
    operation: OperationId,
    key: string = operation,
  ): OperationBreaker {
    const breaker = new CircuitBreaker<
      [action: DownstreamAction],
      InternalAIServiceResponse<unknown>
    >(async (action) => action(), {
      errorThresholdPercentage: 50,
      volumeThreshold: 20,
      resetTimeout: RESET_TIMEOUT_MS,
      rollingCountTimeout: WINDOW_MS,
      timeout: false,
      errorFilter: (error) => !isCircuitFailure(error, operation),
      name: key,
    });
    breaker.on('open', () => {
      this.openedAt.set(key, Date.now());
      setDownstreamBreakerState(key, 1);
    });
    breaker.on('halfOpen', () => {
      this.openedAt.delete(key);
      setDownstreamBreakerState(key, 2);
    });
    breaker.on('close', () => {
      this.openedAt.delete(key);
      setDownstreamBreakerState(key, 0);
    });
    setDownstreamBreakerState(key, 0);
    return breaker;
  }
}
