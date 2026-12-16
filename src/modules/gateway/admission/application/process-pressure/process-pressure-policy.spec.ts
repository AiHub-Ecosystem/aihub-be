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

  it('activates a signal at its enter threshold', () => {
    const subject = policy();

    expect(subject.observe({ eventLoopMs: 199, heapRatio: 0.5 }, 0)).toEqual({
      event_loop: false,
      heap: false,
    });
    expect(
      subject.observe({ eventLoopMs: 200, heapRatio: 0.5 }, 1_000),
    ).toEqual({ event_loop: true, heap: false });
  });

  it('keeps a signal active between exit and enter thresholds', () => {
    const subject = policy();
    subject.observe({ eventLoopMs: 250, heapRatio: 0.5 }, 0);

    expect(
      subject.observe({ eventLoopMs: 150, heapRatio: 0.5 }, 1_000),
    ).toEqual({ event_loop: true, heap: false });
  });

  it('recovers only after the hold period below the exit threshold', () => {
    const subject = policy();
    subject.observe({ eventLoopMs: 250, heapRatio: 0.5 }, 0);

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
    const subject = policy();
    subject.observe({ eventLoopMs: 250, heapRatio: 0.5 }, 0);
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
    const subject = policy();
    subject.observe({ eventLoopMs: 250, heapRatio: 0.95 }, 0);

    expect(
      subject.observe(
        { eventLoopMs: Number.NaN, heapRatio: Number.NaN },
        1_000,
      ),
    ).toEqual({ event_loop: true, heap: true });
  });
});
