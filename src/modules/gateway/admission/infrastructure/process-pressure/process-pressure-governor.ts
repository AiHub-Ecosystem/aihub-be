import type { BeforeApplicationShutdown, OnModuleInit } from '@nestjs/common';

import { JitteredTimer } from '@/common/time/jittered-timer';
import {
  ProcessPressurePolicy,
  type ProcessPressureState,
  type ProcessPressureThresholds,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure-policy';
import type {
  ProcessPressurePort,
  ProcessPressureSample,
  ProcessPressureSignal,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { recordPressureSignal } from './capacity-refusal-metrics';
import {
  type EventLoopDelayMonitor,
  type HeapUsage,
  ProcessPressureSampler,
} from './process-pressure-sampler';

/**
 * Folds periodic process samples into the active-signal state the request
 * paths read. The policy is pure; this class owns only the timer, the clock,
 * and the gauge publication, so a test can drive one pass without a timer.
 */
export class ProcessPressureGovernor
  implements ProcessPressurePort, OnModuleInit, BeforeApplicationShutdown
{
  private state: ProcessPressureState = { event_loop: false, heap: false };
  private readonly timer: JitteredTimer;

  constructor(
    private readonly sample: () => ProcessPressureSample,
    private readonly policy: ProcessPressurePolicy,
    private readonly publish: (
      signal: ProcessPressureSignal,
      active: boolean,
    ) => void = recordPressureSignal,
    private readonly now: () => number = () => Date.now(),
    sampleIntervalMs = 1_000,
  ) {
    this.timer = new JitteredTimer(() => this.runPass(), sampleIntervalMs);
  }

  onModuleInit(): void {
    if (this.policy.isEnabled()) this.timer.start(0);
  }

  beforeApplicationShutdown(): void {
    this.timer.stop();
  }

  hasActiveSignal(): boolean {
    return this.state.event_loop || this.state.heap;
  }

  /** One decision pass, exposed so a test can drive it without the timer. */
  runPass(): void {
    this.state = this.policy.observe(this.sample(), this.now());
    this.publish('event_loop', this.state.event_loop);
    this.publish('heap', this.state.heap);
  }
}

/** The production governor, wired to the real sampler and calibrated thresholds. */
export function createProcessPressureGovernor(
  thresholds: ProcessPressureThresholds,
  sampleIntervalMs: number,
  createMonitor?: () => EventLoopDelayMonitor,
  heapUsage?: () => HeapUsage,
): ProcessPressureGovernor {
  const sampler = new ProcessPressureSampler(createMonitor, heapUsage);
  return new ProcessPressureGovernor(
    () => sampler.sample(),
    new ProcessPressurePolicy(thresholds),
    recordPressureSignal,
    () => Date.now(),
    sampleIntervalMs,
  );
}
