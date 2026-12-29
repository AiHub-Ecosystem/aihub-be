import {
  ProcessPressurePolicy,
  type ProcessPressureThresholds,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure-policy';
import type { ProcessPressureSample } from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import {
  ProcessPressureGovernor,
  createProcessPressureGovernor,
} from './process-pressure-governor';

const THRESHOLDS: ProcessPressureThresholds = {
  eventLoopEnterMs: 200,
  eventLoopExitMs: 100,
  eventLoopMinCpuCores: 0,
  heapEnterRatio: 0.9,
  heapExitRatio: 0.75,
  holdMs: 20_000,
};

describe('ProcessPressureGovernor', () => {
  it('publishes the policy decision and the active signal gauges', () => {
    let sample: ProcessPressureSample = {
      eventLoopMs: 0,
      heapRatio: 0,
      processCpuCores: 0,
    };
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

    sample = { eventLoopMs: 300, heapRatio: 0.95, processCpuCores: 0.01 };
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
      let processCpuCores = 0.01;
      let now = 0;
      const published: boolean[] = [];
      const starts: string[] = [];
      const governor = new ProcessPressureGovernor(
        () => ({ eventLoopMs, heapRatio: 0, processCpuCores }),
        new ProcessPressurePolicy({ ...THRESHOLDS, eventLoopMinCpuCores: 0.5 }),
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

      passAt(-1_000);
      processCpuCores = 0.5;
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
      expect(published).toEqual([false, false, true, true, true, false]);

      eventLoopMs = 300;
      passAt(24_000);
      expect(starts).toEqual(['event_loop', 'event_loop']);
    },
  );

  it('stays inactive while the policy is disabled', () => {
    const governor = new ProcessPressureGovernor(
      () => ({ eventLoopMs: 10_000, heapRatio: 1, processCpuCores: 0.01 }),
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

  it('records every qualifying event-loop sample in count-only mode', () => {
    const delays = [300_000_000, 100_000_000, 250_000_000];
    let index = 0;
    const monitor = {
      percentile: () => delays[index++] ?? 0,
      reset: jest.fn(),
      enable: jest.fn(),
      disable: jest.fn(),
    };
    const recordedCpu: number[] = [];
    const governor = createProcessPressureGovernor(
      { ...THRESHOLDS, eventLoopMinCpuCores: 2 },
      1_000,
      true,
      () => monitor,
      () => ({ heapUsed: 0, heapLimit: 1 }),
      (processCpuCores) => recordedCpu.push(processCpuCores),
    );

    governor.runPass();
    governor.runPass();
    governor.runPass();

    expect(recordedCpu).toHaveLength(2);
    expect(recordedCpu.every(Number.isFinite)).toBe(true);
    expect(governor.hasActiveSignal()).toBe(false);
  });
});
