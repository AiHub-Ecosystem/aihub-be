import { AppError } from '@/common/errors/app-error';
import { outageRetryAfterMs } from '@/common/errors/retry-jitter';

export const WRITING_EMBED_CONCURRENCY_GATE = Symbol(
  'WRITING_EMBED_CONCURRENCY_GATE',
);

/**
 * Per-process bounds for `/embed/` requests that touch Postgres or object
 * storage (#2653, ADR-0283). Sandbox p50 at six concurrent (about 48 ms RTT):
 * entry 129 ms / 39 req/s, exercise 108 ms / 54 req/s, image 213 ms / 25 req/s
 * (165 ms server). Eight leaves 2 of 10 Postgres connections and 8 of 16 S3
 * commands for other routes; 392 queued plus 8 active matches nginx's 400
 * connection ceiling. Seven seconds stays under the 15 s iframe timeout and
 * leaves 3 s of the 10 s attempts and image route deadlines.
 */
export const WRITING_EMBED_GATE_DEFAULTS = {
  maxConcurrent: 8,
  maxQueueSize: 392,
  maxWaitMs: 7_000,
} as const;

const releaseByRequest = new WeakMap<object, () => void>();

export function setWritingEmbedPermitRelease(
  rawRequest: object,
  release: () => void,
): void {
  releaseByRequest.set(rawRequest, release);
}

export function clearWritingEmbedPermitRelease(rawRequest: object): void {
  releaseByRequest.delete(rawRequest);
}

export function releaseWritingEmbedPermit(rawRequest: unknown): void {
  if (typeof rawRequest !== 'object' || rawRequest === null) return;
  releaseByRequest.get(rawRequest)?.();
}

export interface WritingEmbedGatePermit {
  readonly release: () => void;
}

export interface WritingEmbedConcurrencyGateOptions {
  readonly maxConcurrent?: number;
  readonly maxQueueSize?: number;
  readonly maxWaitMs?: number;
  readonly isShuttingDown?: () => boolean;
}

export function writingEmbedGateOverloadedError(
  retryAfterMs: number = outageRetryAfterMs(),
): AppError {
  return new AppError({
    code: 'SERVICE_OVERLOADED',
    message: 'Writing embed requests are temporarily overloaded',
    retryable: true,
    retryAfterMs,
    localRefusal: true,
    diagnostic: 'writing_embed:gate_overloaded',
  });
}

/**
 * Distinguishes a caller abort (client disconnect or route deadline while
 * queued) from queue overflow, wait expiry, or shutdown drain.
 */
export class WritingEmbedGateAbortedError extends Error {
  constructor() {
    super('Writing embed gate wait aborted');
    this.name = 'WritingEmbedGateAbortedError';
  }
}

interface QueueWaiter {
  tryAdmit(permit: WritingEmbedGatePermit): boolean;
  reject(error: Error): void;
}

/**
 * Bounded process-local FIFO gate for `/embed/` requests (#2653, ADR-0283).
 *
 * Unlike ADR-0149's fail-fast shared-client bulkheads, a classroom opening the
 * iframe at once is a short, legitimate burst. Waiting briefly here keeps the
 * burst well below the runtime Postgres pool and S3 bulkhead without raising
 * either shared limit.
 */
export class WritingEmbedConcurrencyGate {
  private readonly maxConcurrent: number;
  private readonly maxQueueSize: number;
  private readonly maxWaitMs: number;
  private readonly isShuttingDown: () => boolean;
  private readonly queue: QueueWaiter[] = [];
  private activeCount = 0;
  private draining = false;

  constructor(options: WritingEmbedConcurrencyGateOptions = {}) {
    this.maxConcurrent =
      options.maxConcurrent ?? WRITING_EMBED_GATE_DEFAULTS.maxConcurrent;
    this.maxQueueSize =
      options.maxQueueSize ?? WRITING_EMBED_GATE_DEFAULTS.maxQueueSize;
    this.maxWaitMs = options.maxWaitMs ?? WRITING_EMBED_GATE_DEFAULTS.maxWaitMs;
    this.isShuttingDown = options.isShuttingDown ?? (() => false);
  }

  get active(): number {
    return this.activeCount;
  }

  get queued(): number {
    return this.queue.length;
  }

  isDraining(): boolean {
    return this.draining || this.isShuttingDown();
  }

  /**
   * Synchronous fast path when capacity is free and nobody is already waiting.
   * Returns `undefined` when the caller must queue or be refused.
   */
  tryAcquire(): WritingEmbedGatePermit | undefined {
    if (
      this.isDraining() ||
      this.queue.length > 0 ||
      this.activeCount >= this.maxConcurrent
    ) {
      return undefined;
    }
    this.activeCount += 1;
    return this.createPermit();
  }

  async acquire(signal: AbortSignal): Promise<WritingEmbedGatePermit> {
    if (this.isDraining()) {
      throw writingEmbedGateOverloadedError();
    }
    if (signal.aborted) {
      throw new WritingEmbedGateAbortedError();
    }
    const immediate = this.tryAcquire();
    if (immediate !== undefined) {
      return immediate;
    }
    if (this.queue.length >= this.maxQueueSize || this.maxWaitMs <= 0) {
      throw writingEmbedGateOverloadedError();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiter: QueueWaiter;
    return await new Promise<WritingEmbedGatePermit>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      waiter = {
        tryAdmit: (permit) => {
          if (settled) return false;
          settled = true;
          cleanup();
          resolve(permit);
          return true;
        },
        reject: fail,
      };
      const onAbort = (): void => fail(new WritingEmbedGateAbortedError());
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
      timer = setTimeout(
        () => fail(writingEmbedGateOverloadedError()),
        this.maxWaitMs,
      );
      timer.unref();
    });
  }

  /** Rejects every queued waiter immediately during graceful shutdown. */
  rejectQueued(): void {
    this.draining = true;
    const waiters = this.queue.splice(0);
    for (const waiter of waiters) {
      waiter.reject(writingEmbedGateOverloadedError());
    }
  }

  private createPermit(): WritingEmbedGatePermit {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.releaseSlot();
      },
    };
  }

  private releaseSlot(): void {
    if (this.isDraining()) {
      this.activeCount -= 1;
      this.rejectQueued();
      return;
    }
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (next === undefined) break;
      // Transfer the held slot directly in FIFO order so a synchronous
      // newcomer cannot barge ahead of a waiting request.
      if (next.tryAdmit(this.createPermit())) {
        return;
      }
    }
    this.activeCount -= 1;
  }
}
