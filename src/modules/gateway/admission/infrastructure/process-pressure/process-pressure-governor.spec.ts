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

    now = 1_000;
    sample = { eventLoopMs: 300, heapRatio: 0.95 };
    governor.runPass();

    expect(governor.hasActiveSignal()).toBe(true);
    expect(events.slice(-2)).toEqual([
      ['event_loop', true],
      ['heap', true],
    ]);
  });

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
