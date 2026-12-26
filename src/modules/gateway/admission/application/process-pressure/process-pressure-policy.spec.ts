import {
  ProcessPressurePolicy,
  type ProcessPressureThresholds,
} from './process-pressure-policy';

const THRESHOLDS: ProcessPressureThresholds = {
  eventLoopEnterMs: 200,
  eventLoopExitMs: 100,
  heapEnterRatio: 0.9,
  heapExitRatio: 0.75,
  holdMs: 20_000,
};

function policy(thresholds: ProcessPressureThresholds = THRESHOLDS) {
  return new ProcessPressurePolicy(thresholds);
}

/** A policy whose event-loop signal became active at 0 ms. */
function activePolicy(heapRatio = 0.5) {
  const subject = policy();
  subject.observe({ eventLoopMs: 250, heapRatio }, -1_000);
  subject.observe({ eventLoopMs: 250, heapRatio }, 0);
  return subject;
}

function eventLoopAt(
  subject: ProcessPressurePolicy,
  eventLoopMs: number,
  nowMs: number,
): boolean {
  return subject.observe({ eventLoopMs, heapRatio: 0 }, nowMs).event_loop;
}

describe('ProcessPressurePolicy', () => {
  it('is off when every enter threshold is zero', () => {
    const subject = policy({
      ...THRESHOLDS,
      eventLoopEnterMs: 0,
      heapEnterRatio: 0,
    });

    expect(subject.isEnabled()).toBe(false);
    expect(subject.observe({ eventLoopMs: 10_000, heapRatio: 1 }, 0)).toEqual({
      event_loop: false,
      heap: false,
    });
  });

  it('activates the event-loop signal at the second stall within a minute', () => {
    const subject = policy();

    expect(eventLoopAt(subject, 200, 0)).toBe(false);
    expect(eventLoopAt(subject, 199, 1_000)).toBe(false);
    expect(eventLoopAt(subject, 200, 60_000)).toBe(true);
  });

  it('ignores stalls more than a minute apart', () => {
    const subject = policy();

    expect(eventLoopAt(subject, 700, 0)).toBe(false);
    expect(eventLoopAt(subject, 700, 60_001)).toBe(false);
    // The later stall still counts as the first of the next pair.
    expect(eventLoopAt(subject, 700, 61_000)).toBe(true);
  });

  it('starts again on one stall soon after recovering', () => {
    const subject = activePolicy();
    eventLoopAt(subject, 20, 1_000);
    expect(eventLoopAt(subject, 20, 21_000)).toBe(false);

    expect(eventLoopAt(subject, 200, 22_000)).toBe(true);
  });

  it('keeps a signal active between exit and enter thresholds', () => {
    const subject = activePolicy();

    expect(
      subject.observe({ eventLoopMs: 150, heapRatio: 0.5 }, 1_000),
    ).toEqual({ event_loop: true, heap: false });
  });

  it('recovers only after the hold period below the exit threshold', () => {
    const subject = activePolicy();

    expect(subject.observe({ eventLoopMs: 99, heapRatio: 0.5 }, 1_000)).toEqual(
      { event_loop: true, heap: false },
    );
    expect(
      subject.observe({ eventLoopMs: 99, heapRatio: 0.5 }, 20_999),
    ).toEqual({ event_loop: true, heap: false });
    expect(
      subject.observe({ eventLoopMs: 99, heapRatio: 0.5 }, 21_000),
    ).toEqual({ event_loop: false, heap: false });
  });

  it('restarts the hold when a sample rises back above the exit threshold', () => {
    const subject = activePolicy();
    subject.observe({ eventLoopMs: 99, heapRatio: 0.5 }, 1_000);
    subject.observe({ eventLoopMs: 150, heapRatio: 0.5 }, 2_000);

    expect(subject.observe({ eventLoopMs: 99, heapRatio: 0.5 }, 3_000)).toEqual(
      { event_loop: true, heap: false },
    );
    expect(
      subject.observe({ eventLoopMs: 99, heapRatio: 0.5 }, 22_999),
    ).toEqual({ event_loop: true, heap: false });
    expect(
      subject.observe({ eventLoopMs: 99, heapRatio: 0.5 }, 23_000),
    ).toEqual({ event_loop: false, heap: false });
  });

  it('tracks heap pressure independently of event-loop pressure', () => {
    const subject = policy();

    expect(subject.observe({ eventLoopMs: 0, heapRatio: 0.95 }, 0)).toEqual({
      event_loop: false,
      heap: true,
    });
    expect(subject.observe({ eventLoopMs: 0, heapRatio: 0.7 }, 1_000)).toEqual({
      event_loop: false,
      heap: true,
    });
    expect(subject.observe({ eventLoopMs: 0, heapRatio: 0.7 }, 20_999)).toEqual(
      { event_loop: false, heap: true },
    );
    expect(subject.observe({ eventLoopMs: 0, heapRatio: 0.7 }, 21_000)).toEqual(
      { event_loop: false, heap: false },
    );
  });

  it('ignores a non-finite sample', () => {
    const subject = activePolicy(0.95);

    expect(
      subject.observe(
        { eventLoopMs: Number.NaN, heapRatio: Number.NaN },
        1_000,
      ),
    ).toEqual({ event_loop: true, heap: true });
  });
});
