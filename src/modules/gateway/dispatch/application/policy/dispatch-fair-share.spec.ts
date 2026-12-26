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

describe('organizationSlotCeiling', () => {
  it.each([
    // limit, competing Organizations, ceiling
    [10, 1, 8],
    [10, 2, 5],
    [10, 3, 4],
    [2, 1, 1],
    [2, 2, 1],
    [2, 5, 1],
    [20, 1, 17],
  ])('of limit %i among %i is %i', (limit, competing, ceiling) => {
    expect(organizationSlotCeiling(limit, competing)).toBe(ceiling);
  });
});

describe('DispatchFairShare', () => {
  describe('equal shares under competition (ADR-0279)', () => {
    const origin = 'https://ai.test';

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    function fill(
      fairShare: DispatchFairShare,
      slots: FakeSlots,
      owner: string,
      count: number,
    ): void {
      for (let i = 0; i < count; i += 1) {
        expect(acquireFor(fairShare, slots, owner)).toBe('admitted');
      }
    }

    function finish(
      fairShare: DispatchFairShare,
      slots: FakeSlots,
      owner: string,
    ): void {
      slots.release();
      fairShare.release(origin, owner);
    }

    it('gives freed slots to the Organization below its share until both are equal', async () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(10);
      fill(fairShare, slots, 'org_a', 8);
      fill(fairShare, slots, 'org_b', 2);

      // org_a is over its lowered ceiling: its running work goes on, but it
      // takes no new slot.
      const backlog = acquireFor(fairShare, slots, 'org_a');
      const waiting = Array.from({ length: 4 }, () =>
        acquireFor(fairShare, slots, 'org_b'),
      );
      for (let i = 0; i < 3; i += 1) finish(fairShare, slots, 'org_a');
      expect(
        await Promise.all(
          waiting.slice(0, 3).map((entry) => Promise.resolve(entry)),
        ),
      ).toEqual(['admitted', 'admitted', 'admitted']);

      // Five each: both wait at their own ceiling, so neither starves.
      await jest.advanceTimersByTimeAsync(2_000);
      expect(await backlog).toBe('over-share');
      expect(await waiting[3]).toBe('over-share');
      expect(fairShare.starvedWaits(origin)).toBe(0);
    });

    it('raises the ceiling again when the last competitor gives up waiting', async () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(10);
      fill(fairShare, slots, 'org_a', 6);
      slots.setLimit(6);
      const caller = new AbortController();
      const competitor = acquireFor(fairShare, slots, 'org_b', {
        signal: caller.signal,
      });
      const waiting = acquireFor(fairShare, slots, 'org_a');
      slots.setLimit(10);

      caller.abort();

      expect(await competitor).toBe('saturated');
      expect(await waiting).toBe('admitted');
    });

    it('counts a wait that expires below the share, but not one its caller ended', async () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(10);
      fill(fairShare, slots, 'org_a', 8);
      fill(fairShare, slots, 'org_b', 2);

      const caller = new AbortController();
      const abandoned = acquireFor(fairShare, slots, 'org_b', {
        signal: caller.signal,
      });
      caller.abort();
      expect(await abandoned).toBe('saturated');
      expect(fairShare.starvedWaits(origin)).toBe(0);

      const starved = acquireFor(fairShare, slots, 'org_b');
      await jest.advanceTimersByTimeAsync(2_000);
      expect(await starved).toBe('saturated');
      expect(fairShare.starvedWaits(origin)).toBe(1);
      expect(fairShare.starvedWaits('https://other.test')).toBe(0);
    });
  });

  describe('sheddingDenominator', () => {
    const origin = 'https://ai.test';

    it('returns the target when nothing is held or the target is zero', () => {
      const fairShare = new DispatchFairShare();

      expect(fairShare.sheddingDenominator(origin, 16)).toBe(16);
      expect(fairShare.sheddingDenominator(origin, 0)).toBe(0);
    });

    it('keeps the target when a single Organization is within its ceiling', () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(20);

      for (let i = 0; i < organizationSlotCeiling(20); i += 1) {
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
      }

      expect(fairShare.sheddingDenominator(origin, 20)).toBe(20);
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
      expect(fairShare.sheddingDenominator(origin, 16)).toBe(17);
      expect(15 / fairShare.sheddingDenominator(origin, 16)).toBeLessThan(0.9);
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
      expect(fairShare.sheddingDenominator(origin, 16)).toBe(17);

      expect(acquireFor(fairShare, slots, 'org_b')).toBe('admitted');
      expect(fairShare.sheddingDenominator(origin, 16)).toBe(16);

      // Releasing org_b while org_a still holds 15 restores single-holder protection.
      slots.release();
      fairShare.release(origin, 'org_b');
      expect(fairShare.sheddingDenominator(origin, 16)).toBe(17);
    });

    it('drops to target while a competing Organization queues and restores on departure', async () => {
      jest.useFakeTimers();
      try {
        const fairShare = new DispatchFairShare();
        const slots = new FakeSlots(15);

        for (let i = 0; i < 12; i += 1) {
          expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
        }
        // Target drops below org_a's held slots (12 >= 10), leaving no free slot.
        slots.setLimit(10);
        expect(fairShare.sheddingDenominator(origin, 10)).toBe(14);

        // org_a's own queued waiter is not a competing Organization.
        const selfController = new AbortController();
        const selfQueued = acquireFor(fairShare, slots, 'org_a', {
          signal: selfController.signal,
        });
        expect(fairShare.sheddingDenominator(origin, 10)).toBe(14);

        // Competing org_b arrives and queues because no slot is available.
        const competitorController = new AbortController();
        const competitorQueued = acquireFor(fairShare, slots, 'org_b', {
          signal: competitorController.signal,
        });
        expect(fairShare.sheddingDenominator(origin, 10)).toBe(10);

        // When org_b departs by abort without taking a slot, org_a is alone again.
        competitorController.abort();
        expect(await competitorQueued).toBe('saturated');
        expect(fairShare.sheddingDenominator(origin, 10)).toBe(14);

        // A second competing arrival switches back to target and restores on timeout.
        const competitorTimed = acquireFor(fairShare, slots, 'org_c', {
          maxWaitMs: 500,
        });
        expect(fairShare.sheddingDenominator(origin, 10)).toBe(10);
        await jest.advanceTimersByTimeAsync(500);
        expect(await competitorTimed).toBe('saturated');
        expect(fairShare.sheddingDenominator(origin, 10)).toBe(14);

        selfController.abort();
        expect(await selfQueued).toBe('over-share');
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps utilization at or above recovery threshold while many legacy holds drain at a low target', () => {
      const fairShare = new DispatchFairShare();
      const slots = new FakeSlots(20);

      for (let i = 0; i < 14; i += 1) {
        expect(acquireFor(fairShare, slots, 'org_a')).toBe('admitted');
      }
      slots.setLimit(2);

      const denominator = fairShare.sheddingDenominator(origin, 2);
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

      expect(fairShare.sheddingDenominator(origin, 16)).toBe(17);
      expect(acquireFor(fairShare, slots, 'org_b')).toBe('admitted');
      expect(fairShare.sheddingDenominator(origin, 16)).toBe(16);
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

    it('does not record demand or retain waiters when a wait times out with zero held slots', async () => {
      jest.useFakeTimers();
      try {
        const fairShare = new DispatchFairShare();
        const blockedSlots: DispatchSlots = {
          limit: () => 2,
          tryTake: () => false,
        };

        const waiter = fairShare.acquire({
          origin,
          organizationId: 'org_a',
          environment: 'production',
          maxWaitMs: DISPATCH_FAIR_SHARE_POLICY.maxWaitMs,
          signal: new AbortController().signal,
          slots: blockedSlots,
        });
        expect(waiter).toBeInstanceOf(Promise);
        expect(fairShare.depth()).toEqual([
          { origin, environment: 'production', queued: 1 },
        ]);

        await jest.advanceTimersByTimeAsync(
          DISPATCH_FAIR_SHARE_POLICY.maxWaitMs,
        );
        expect(await waiter).toBe('saturated');
        expect(fairShare.consumeDemand(origin)).toBe(false);
        expect(fairShare.depth()).toEqual([]);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
