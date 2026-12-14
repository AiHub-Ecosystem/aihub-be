import { AppError } from '@/common/errors/app-error';
import { jitteredRetryAfterMs } from '@/common/errors/retry-jitter';
import { CONCURRENCY_RETRY_AFTER_MS } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { SHEDDING_POLICY } from '@/modules/gateway/admission/application/shedding/shedding-policy';

/** Bounds of an AI Service Dispatch Fair Share wait (ADR-0218). */
export const DISPATCH_FAIR_SHARE_POLICY = Object.freeze({
  /** The longest a dispatch waits for a slot; its own deadline may cut it shorter. */
  maxWaitMs: 2_000,
  /** Waiters one Organization may queue at one origin; the next is refused. */
  maxWaitersPerOrganization: 10,
});

/**
 * Slots one Organization may hold at an origin whose adaptive limit is `limit`.
 *
 * It stays strictly below the share at which shedding starts, so a single
 * Organization's burst can neither fill the origin nor shed everyone else's
 * grading. Two Organizations filling it together is real load, and shedding
 * then behaves as before.
 */
export function organizationSlotCeiling(limit: number): number {
  return Math.max(1, Math.ceil(limit * SHEDDING_POLICY.enterShedLevel1) - 1);
}

/**
 * The error for a dispatch that never took a slot. Over its share, the
 * Organization is told to slow down; below it, the origin itself is full.
 */
export function fairShareRefusal(
  outcome: Exclude<FairShareOutcome, 'admitted'>,
): AppError {
  if (outcome === 'over-share') {
    return new AppError({
      code: 'CONCURRENCY_LIMIT',
      message: 'Concurrency limit exceeded',
      retryable: true,
      retryAfterMs: jitteredRetryAfterMs(
        CONCURRENCY_RETRY_AFTER_MS,
        Math.random,
        CONCURRENCY_RETRY_AFTER_MS,
      ),
      diagnostic: 'dispatch:fair_share_exceeded',
    });
  }
  return new AppError({
    code: 'AI_SERVICE_UNAVAILABLE',
    message: 'AI service is temporarily unavailable',
    retryable: true,
    diagnostic: 'ai_service:bulkhead_exhausted',
  });
}

/** The origin's adaptive capacity, as the fair share sees it. */
export interface DispatchSlots {
  limit(): number;
  /** Takes one slot when the origin has room; never waits. */
  tryTake(): boolean;
}

/**
 * A wait ends the same way at its bound or on abort: an aborted request is
 * usually one whose deadline fired at that same moment, and either way its
 * caller learns why it was never dispatched.
 */
export type FairShareOutcome =
  | 'admitted'
  /** The Organization's queue is full, or its wait ended at its own ceiling. */
  | 'over-share'
  /** Its wait ended below its ceiling: the origin itself stayed full. */
  | 'saturated';

export interface FairQueueDepthSample {
  readonly origin: string;
  readonly environment: string;
  readonly queued: number;
}

export interface FairShareRequest {
  readonly origin: string;
  /** Dispatches without an Organization share one bucket. */
  readonly organizationId: string | undefined;
  readonly environment: string;
  readonly maxWaitMs: number;
  readonly signal: AbortSignal;
  readonly slots: DispatchSlots;
}

interface Waiter {
  readonly environment: string;
  settle(outcome: FairShareOutcome): void;
}

interface OriginShare {
  readonly held: Map<string, number>;
  /** Insertion order breaks ties; a served Organization moves last. */
  readonly queues: Map<string, Waiter[]>;
  slots: DispatchSlots;
  /** Coalesced evidence that a queued waiter exhausted its permitted wait. */
  expiredDemand: boolean;
}

const UNATTRIBUTED = '';

/**
 * Divides each origin's adaptive dispatch capacity between Organizations.
 *
 * ponytail: process-local, like the adaptive limit it divides (ADR-0185);
 * fairness holds within one instance. Share it through Redis when Production
 * runs several instances.
 */
export class DispatchFairShare {
  private readonly origins = new Map<string, OriginShare>();

  /** Settles at once, without a promise, when the dispatch never queues. */
  acquire(
    request: FairShareRequest,
  ): FairShareOutcome | Promise<FairShareOutcome> {
    const owner = request.organizationId ?? UNATTRIBUTED;
    const share = this.originShare(request.origin, request.slots);
    if (request.signal.aborted) return this.unadmitted(share, owner);

    if (
      !share.queues.has(owner) &&
      !this.hasEligibleWaiter(share) &&
      this.held(share, owner) < this.ceiling(share) &&
      share.slots.tryTake()
    ) {
      share.held.set(owner, this.held(share, owner) + 1);
      return 'admitted';
    }

    const queue = share.queues.get(owner) ?? [];
    if (queue.length >= DISPATCH_FAIR_SHARE_POLICY.maxWaitersPerOrganization) {
      return 'over-share';
    }

    return new Promise<FairShareOutcome>((resolve) => {
      let settled = false;
      const leave = (outcome: FairShareOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal.removeEventListener('abort', onAbort);
        const index = queue.indexOf(waiter);
        if (index !== -1) queue.splice(index, 1);
        if (queue.length === 0 && share.queues.get(owner) === queue) {
          share.queues.delete(owner);
        }
        this.clearExpiredDemandWhenIdle(share);
        resolve(outcome);
      };
      const waiter: Waiter = {
        environment: request.environment,
        settle: leave,
      };
      const onAbort = () => leave(this.unadmitted(share, owner));
      const onTimeout = () => {
        if (!settled && share.held.size > 0) {
          share.expiredDemand = true;
        }
        leave(this.unadmitted(share, owner));
      };
      const timer = setTimeout(onTimeout, Math.max(0, request.maxWaitMs));
      timer.unref?.();
      request.signal.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
      share.queues.set(owner, queue);
      // A grown adaptive limit frees capacity without a release; hand it out.
      this.drain(share);
    });
  }

  /** Returns a slot taken by `acquire` and hands freed capacity to waiters. */
  release(origin: string, organizationId: string | undefined): void {
    const share = this.origins.get(origin);
    if (share === undefined) return;
    const owner = organizationId ?? UNATTRIBUTED;
    const held = this.held(share, owner) - 1;
    if (held > 0) share.held.set(owner, held);
    else share.held.delete(owner);
    this.drain(share);
    this.clearExpiredDemandWhenIdle(share);
  }

  /**
   * Whether `origin` has held-back demand for the next adaptive completion
   * sample: any live waiter, or one coalesced expired-wait signal consumed by
   * this read.
   */
  consumeDemand(origin: string): boolean {
    const share = this.origins.get(origin);
    if (share === undefined) return false;
    const hadExpired = share.expiredDemand;
    share.expiredDemand = false;
    return share.queues.size > 0 || hadExpired;
  }

  /**
   * Effective shedding denominator for `origin` given the adaptive `target`.
   *
   * When one Organization alone is draining holds above a lowered target's
   * share and no competing Organization is waiting in the fair-share queue,
   * scaling the denominator keeps single-Organization drain below the
   * shedding threshold while leaving `target` intact as soon as another
   * Organization holds a slot or waits in the queue.
   */
  sheddingDenominator(origin: string, target: number): number {
    if (target <= 0) return target;
    const share = this.origins.get(origin);
    if (share === undefined || share.held.size !== 1) return target;
    const first = share.held.entries().next();
    if (first.done === true) return target;
    const [onlyOwner, onlyHeld] = first.value;
    if (this.hasCompetingWaiter(share, onlyOwner)) return target;
    return Math.max(
      target,
      Math.floor(onlyHeld / SHEDDING_POLICY.enterShedLevel1) + 1,
    );
  }

  /** Queued dispatches per origin and Environment, for the depth gauge. */
  depth(): readonly FairQueueDepthSample[] {
    const samples = new Map<
      string,
      { -readonly [K in keyof FairQueueDepthSample]: FairQueueDepthSample[K] }
    >();
    for (const [origin, share] of this.origins) {
      for (const queue of share.queues.values()) {
        for (const waiter of queue) {
          const key = `${origin}\n${waiter.environment}`;
          const sample = samples.get(key) ?? {
            origin,
            environment: waiter.environment,
            queued: 0,
          };
          sample.queued += 1;
          samples.set(key, sample);
        }
      }
    }
    return [...samples.values()];
  }

  private drain(share: OriginShare): void {
    for (;;) {
      // The waiting Organization holding the fewest slots goes first, so a
      // newcomer passes a burst's backlog; ties keep round-robin order.
      let next: [string, Waiter[]] | undefined;
      for (const entry of share.queues) {
        const held = this.held(share, entry[0]);
        if (
          entry[1].length > 0 &&
          held < this.ceiling(share) &&
          (next === undefined || held < this.held(share, next[0]))
        ) {
          next = entry;
        }
      }
      if (next === undefined || !share.slots.tryTake()) return;
      const [owner, queue] = next;
      share.held.set(owner, this.held(share, owner) + 1);
      // Moving the served Organization last is the round-robin step.
      share.queues.delete(owner);
      share.queues.set(owner, queue);
      queue[0]?.settle('admitted');
    }
  }

  private hasEligibleWaiter(share: OriginShare): boolean {
    for (const [owner, queue] of share.queues) {
      if (queue.length > 0 && this.held(share, owner) < this.ceiling(share)) {
        return true;
      }
    }
    return false;
  }

  private unadmitted(share: OriginShare, owner: string): FairShareOutcome {
    return this.held(share, owner) >= this.ceiling(share)
      ? 'over-share'
      : 'saturated';
  }

  private ceiling(share: OriginShare): number {
    return organizationSlotCeiling(share.slots.limit());
  }

  private hasCompetingWaiter(share: OriginShare, onlyOwner: string): boolean {
    for (const owner of share.queues.keys()) {
      if (owner !== onlyOwner) return true;
    }
    return false;
  }

  private clearExpiredDemandWhenIdle(share: OriginShare): void {
    if (share.held.size === 0 && share.queues.size === 0) {
      share.expiredDemand = false;
    }
  }

  private held(share: OriginShare, owner: string): number {
    return share.held.get(owner) ?? 0;
  }

  private originShare(origin: string, slots: DispatchSlots): OriginShare {
    let share = this.origins.get(origin);
    if (share === undefined) {
      share = {
        held: new Map(),
        queues: new Map(),
        slots,
        expiredDemand: false,
      };
      this.origins.set(origin, share);
    }
    share.slots = slots;
    return share;
  }
}
