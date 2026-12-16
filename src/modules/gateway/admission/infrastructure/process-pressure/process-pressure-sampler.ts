import { monitorEventLoopDelay } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';

import type { ProcessPressureSample } from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';

/** The part of an event-loop delay monitor this module reads. */
export interface EventLoopDelayMonitor {
  percentile(percentile: number): number;
  enable(): void;
  reset(): void;
}

export interface HeapUsage {
  readonly heapUsed: number;
  readonly heapLimit: number;
}

/**
 * The window p99 in milliseconds.
 */
export function eventLoopSampleMs(monitor: EventLoopDelayMonitor): number {
  return monitor.percentile(99) / 1_000_000;
}

export function heapSampleRatio(usage: HeapUsage): number {
  return usage.heapLimit > 0 ? usage.heapUsed / usage.heapLimit : 0;
}

/**
 * Samples this process for the governor. It owns a monitor separate from the
 * `/metrics` one, so neither read resets the other (ADR-0255 section 7).
 *
 * The window is reset after every read: `monitorEventLoopDelay` only resets on
 * `reset()`, so without this one spike would hold p99 high forever.
 */
export class ProcessPressureSampler {
  private readonly eventLoopDelay: EventLoopDelayMonitor;

  constructor(
    createMonitor: () => EventLoopDelayMonitor = () =>
      monitorEventLoopDelay({ resolution: 20 }),
    private readonly heapUsage: () => HeapUsage = () => {
      const usage = process.memoryUsage();
      return {
        heapUsed: usage.heapUsed,
        heapLimit: getHeapStatistics().heap_size_limit,
      };
    },
  ) {
    this.eventLoopDelay = createMonitor();
    this.eventLoopDelay.enable();
  }

  sample(): ProcessPressureSample {
    const sample = {
      eventLoopMs: eventLoopSampleMs(this.eventLoopDelay),
      heapRatio: heapSampleRatio(this.heapUsage()),
    };
    this.eventLoopDelay.reset();
    return sample;
  }
}
