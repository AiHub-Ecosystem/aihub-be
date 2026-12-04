import {
  DISPATCH_FAIR_SHARE_POLICY,
  DispatchFairShare,
  type DispatchSlots,
  type FairShareOutcome,
  organizationSlotCeiling,
} from './dispatch-fair-share';

class FakeSlots implements DispatchSlots {
  inFlight = 0;

  constructor(private currentLimit: number) {}

  limit(): number {
    return this.currentLimit;
  }

  setLimit(next: number): void {
    this.currentLimit = next;
  }

  tryTake(): boolean {
    if (this.inFlight >= this.currentLimit) return false;
    this.inFlight += 1;
    return true;
  }

  release(): void {
    if (this.inFlight > 0) this.inFlight -= 1;
  }
}

function acquireFor(
  fairShare: DispatchFairShare,
  slots: FakeSlots,
  organizationId: string | undefined,
  options: {
    readonly origin?: string;
    readonly maxWaitMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): FairShareOutcome | Promise<FairShareOutcome> {
  return fairShare.acquire({
    origin: options.origin ?? 'https://ai.test',
    organizationId,
    environment: 'production',
    maxWaitMs: options.maxWaitMs ?? DISPATCH_FAIR_SHARE_POLICY.maxWaitMs,
    signal: options.signal ?? new AbortController().signal,
    slots,
  });
}

describe('DispatchFairShare', () => {
  describe('sheddingLimit', () => {
    const origin = 'https://ai.test';

    it('returns the target when nothing is held or the target is zero', () => {
      const fairShare = new DispatchFairShare();

      expect(fairShare.sheddingLimit(origin, 16)).toBe(16);
      expect(fairShare.sheddingLimit(origin, 0)).toBe(0);
    });

    it('keeps the target when a single Organization is within its ceiling', () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(20);

      for (let i = 0; i < organizationSlotCeiling(20); i += 1) {
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
      }

      expect(fairShare.sheddingLimit(origin, 20)).toBe(20);
    });

    it('raises the shedding denominator while a single Organization drains above a lowered target ceiling', () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(20);

      for (let i = 0; i < 17; i += 1) {
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
      }
      slots.setLimit(16);
      slots.release();
      fairShare.release(origin, 'org_a');
      slots.release();
      fairShare.release(origin, 'org_a');

      // 15 held by org_a alone against target 16 (ceiling 14): 15 / 17 < 0.9.
      expect(fairShare.sheddingLimit(origin, 16)).toBe(17);
      expect(15 / fairShare.sheddingLimit(origin, 16)).toBeLessThan(0.9);
    });

    it('drops back to the target as soon as a second Organization holds a slot', () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(20);

      for (let i = 0; i < 17; i += 1) {
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
      }
      slots.setLimit(16);
      for (let i = 0; i < 2; i += 1) {
        slots.release();
        fairShare.release(origin, 'org_a');
      }
      expect(fairShare.sheddingLimit(origin, 16)).toBe(17);

      expect(acquireFor(fairShare, slots, 'org_b')).toBe('admitted');
      expect(fairShare.sheddingLimit(origin, 16)).toBe(16);

      // Releasing org_b while org_a still holds 15 restores single-holder protection.
      slots.release();
      fairShare.release(origin, 'org_b');
      expect(fairShare.sheddingLimit(origin, 16)).toBe(17);
    });

    it('keeps utilization at or above recovery threshold while many legacy holds drain at a low target', () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(20);

      for (let i = 0; i < 14; i += 1) {
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
      }
      slots.setLimit(2);

      const denominator = fairShare.sheddingLimit(origin, 2);
      expect(denominator).toBe(16);
      expect(14 / denominator).toBe(0.875);
    });

    it('treats unattributed dispatches as one Organization bucket', () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(20);

      for (let i = 0; i < 15; i += 1) {
        expect(acquireFor(fairShare, slots, undefined)).toBe('admitted');
      }
      slots.setLimit(16);

      expect(fairShare.sheddingLimit(origin, 16)).toBe(17);
      expect(acquireFor(fairShare, slots, 'org_b')).toBe('admitted');
      expect(fairShare.sheddingLimit(origin, 16)).toBe(16);
    });
  });

  describe('consumeDemand (dispatch demand episode)', () => {
    const origin = 'https://ai.test';

    it('reports false when the origin has no waiters or expired demand', () => {
      const fairShare = new DispatchFairShare();
      expect(fairShare.consumeDemand(origin)).toBe(false);
    });

    it('reports true while a waiter is still queued', () => {
      jest.useFakeTimers();
      try {
        const fairShare = new DispatchFairShare();
        const slots = new FakeSlots(2);

        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
        const waiting = acquireFor(fairShare, slots, 'org_a');
        expect(waiting).toBeInstanceOf(Promise);

        expect(fairShare.consumeDemand(origin)).toBe(true);

        slots.release();
        fairShare.release(origin, 'org_a');
        return expect(waiting).resolves.toBe('admitted');
      } finally {
        jest.useRealTimers();
      }
    });

    it('records one coalesced expired demand signal when a queued waiter exhausts its wait', async () => {
      jest.useFakeTimers();
      try {
        const fairShare = new DispatchFairShare();
        const slots = new FakeSlots(2);

        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
        expect(acquireFor(fairShare, slots, 'org_b')).toBe('admitted');

        // Multiple waiters enter the queue and all expire before completion.
        const w1 = acquireFor(fairShare, slots, 'org_a');
        const w2 = acquireFor(fairShare, slots, 'org_a', { maxWaitMs: 500 });

        await jest.advanceTimersByTimeAsync(2_000);
        expect(await w1).toBe('over-share');
        expect(await w2).toBe('over-share');

        // Expired demand informs exactly one completion sample, not one per waiter.
        expect(fairShare.consumeDemand(origin)).toBe(true);
        expect(fairShare.consumeDemand(origin)).toBe(false);

        // New eligible demand rearms the signal.
        const w3 = acquireFor(fairShare, slots, 'org_a');
        await jest.advanceTimersByTimeAsync(2_000);
        expect(await w3).toBe('over-share');
        expect(fairShare.consumeDemand(origin)).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not record historical demand on caller abort or queue-full refusal', async () => {
      jest.useFakeTimers();
      try {
        const fairShare = new DispatchFairShare();
        const slots = new FakeSlots(2);
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');

        // Already-aborted signal never enters the queue.
        const alreadyAborted = new AbortController();
        alreadyAborted.abort();
        expect(
          acquireFor(fairShare, slots, 'org_a', {
            signal: alreadyAborted.signal,
          }),
        ).toBe('over-share');
        expect(fairShare.consumeDemand(origin)).toBe(false);

        // Fill the 10-waiter queue with abortable callers, then overflow once.
        const controllers = Array.from(
          { length: DISPATCH_FAIR_SHARE_POLICY.maxWaitersPerOrganization },
          () => new AbortController(),
        );
        const queued = controllers.map((controller) =>
          acquireFor(fairShare, slots, 'org_a', { signal: controller.signal }),
        );
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('over-share');

        for (const controller of controllers) {
          controller.abort();
        }
        expect(
          await Promise.all(queued.map((entry) => Promise.resolve(entry))),
        ).toEqual(controllers.map(() => 'over-share'));
        expect(fairShare.consumeDemand(origin)).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it('ends the episode once no dispatch or waiter remains', async () => {
      jest.useFakeTimers();
      try {
        const fairShare = new DispatchFairShare();
        const slots = new FakeSlots(2);

        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
        const waiter = acquireFor(fairShare, slots, 'org_a');
        await jest.advanceTimersByTimeAsync(2_000);
        expect(await waiter).toBe('over-share');

        // Releasing the last held dispatch with no waiters ends the episode
        // even without a separate consumeDemand call.
        slots.release();
        fairShare.release(origin, 'org_a');
        expect(fairShare.consumeDemand(origin)).toBe(false);

        // A later lone request in a quiet period sees no leftover demand.
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
        expect(fairShare.consumeDemand(origin)).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
