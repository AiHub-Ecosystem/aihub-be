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

type CpuUsage = ReturnType<typeof process.cpuUsage>;

/**
 * The window p99 in milliseconds.
 */
export function eventLoopSampleMs(monitor: EventLoopDelayMonitor): number {
  return monitor.percentile(99) / 1_000_000;
}

export function heapSampleRatio(usage: HeapUsage): number {
  return usage.heapLimit > 0 ? usage.heapUsed / usage.heapLimit : 0;
}

export function processCpuSampleCores(
  previous: CpuUsage,
  current: CpuUsage,
  elapsedNanoseconds: bigint,
): number {
  const elapsedMicroseconds = Number(elapsedNanoseconds) / 1_000;
  const usedMicroseconds =
    current.user - previous.user + current.system - previous.system;
  return elapsedMicroseconds > 0
    ? Math.max(0, usedMicroseconds / elapsedMicroseconds)
    : 0;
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
  private previousCpuUsage: CpuUsage;
  private previousCpuAt: bigint;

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
    private readonly readCpuUsage: () => CpuUsage = () => process.cpuUsage(),
    private readonly nowNanoseconds: () => bigint = () =>
      process.hrtime.bigint(),
  ) {
    this.eventLoopDelay = createMonitor();
    this.eventLoopDelay.enable();
    this.previousCpuUsage = this.readCpuUsage();
    this.previousCpuAt = this.nowNanoseconds();
  }

  sample(): ProcessPressureSample {
    const eventLoopMs = eventLoopSampleMs(this.eventLoopDelay);
    const heapRatio = heapSampleRatio(this.heapUsage());
    const currentCpuUsage = this.readCpuUsage();
    const currentCpuAt = this.nowNanoseconds();
    const sample = {
      eventLoopMs,
      heapRatio,
      processCpuCores: processCpuSampleCores(
        this.previousCpuUsage,
        currentCpuUsage,
        currentCpuAt - this.previousCpuAt,
      ),
    };
    this.previousCpuUsage = currentCpuUsage;
    this.previousCpuAt = currentCpuAt;
    this.eventLoopDelay.reset();
    return sample;
  }
}
