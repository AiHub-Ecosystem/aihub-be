import {
  ProcessPressurePolicy,
  type ProcessPressureThresholds,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure-policy';
import type { ProcessPressureSample } from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { ProcessPressureGovernor } from './process-pressure-governor';

const THRESHOLDS: ProcessPressureThresholds = {
  eventLoopEnterMs: 200,
  eventLoopExitMs: 100,
  heapEnterRatio: 0.9,
  heapExitRatio: 0.75,
  holdMs: 20_000,
};

describe('ProcessPressureGovernor', () => {
  it('publishes the policy decision and the active signal gauges', () => {
    let sample: ProcessPressureSample = { eventLoopMs: 0, heapRatio: 0 };
    let now = 0;
    const events: [string, boolean][] = [];
    const governor = new ProcessPressureGovernor(
      () => sample,
      new ProcessPressurePolicy(THRESHOLDS),
      (signal, active) => events.push([signal, active]),
      () => now,
    );

    governor.runPass();
    expect(events).toEqual([
      ['event_loop', false],
      ['heap', false],
    ]);
    expect(governor.hasActiveSignal()).toBe(false);

    sample = { eventLoopMs: 300, heapRatio: 0.95 };
    now = 1_000;
    governor.runPass();
    now = 2_000;
    governor.runPass();

    expect(governor.hasActiveSignal()).toBe(true);
    expect(events.slice(-2)).toEqual([
      ['event_loop', true],
      ['heap', true],
    ]);
  });

  it.each([
    { countOnly: false, refuses: true },
    { countOnly: true, refuses: false },
  ])(
    'counts each start once and refuses: $refuses when count-only is $countOnly',
    ({ countOnly, refuses }) => {
      let eventLoopMs = 300;
      let now = 0;
      const published: boolean[] = [];
      const starts: string[] = [];
      const governor = new ProcessPressureGovernor(
        () => ({ eventLoopMs, heapRatio: 0 }),
        new ProcessPressurePolicy(THRESHOLDS),
        (signal, active) => {
          if (signal === 'event_loop') published.push(active);
        },
        () => now,
        1_000,
        (signal) => starts.push(signal),
        countOnly,
      );
      const passAt = (at: number) => {
        now = at;
        governor.runPass();
      };

      passAt(0);
      expect(starts).toEqual([]);
      passAt(1_000);
      passAt(2_000);
      expect(starts).toEqual(['event_loop']);
      expect(governor.hasActiveSignal()).toBe(refuses);

      eventLoopMs = 10;
      passAt(3_000);
      passAt(23_000);
      expect(governor.hasActiveSignal()).toBe(false);
      expect(published).toEqual([false, true, true, true, false]);

      eventLoopMs = 300;
      passAt(24_000);
      expect(starts).toEqual(['event_loop', 'event_loop']);
    },
  );

  it('stays inactive while the policy is disabled', () => {
    const governor = new ProcessPressureGovernor(
      () => ({ eventLoopMs: 10_000, heapRatio: 1 }),
      new ProcessPressurePolicy({
        ...THRESHOLDS,
        eventLoopEnterMs: 0,
        heapEnterRatio: 0,
      }),
      jest.fn(),
      () => 0,
    );

    governor.runPass();

    expect(governor.hasActiveSignal()).toBe(false);
  });
});
