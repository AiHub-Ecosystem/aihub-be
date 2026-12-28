import type {
  ProcessPressureSample,
  ProcessPressureSignal,
} from './process-pressure.port';

/** Measured thresholds; a zero enter threshold disables its signal. */
export interface ProcessPressureThresholds {
  readonly eventLoopEnterMs: number;
  readonly eventLoopExitMs: number;
  readonly eventLoopMinCpuCores: number;
  readonly heapEnterRatio: number;
  readonly heapExitRatio: number;
  readonly holdMs: number;
}

export type ProcessPressureState = Readonly<
  Record<ProcessPressureSignal, boolean>
>;

/**
 * A second event-loop stall within this time starts a refusal (ADR-0280). One
 * stall alone is usually the host, not AIHUB's own load.
 */
const EVENT_LOOP_CONFIRM_MS = 60_000;

interface SignalState {
  active: boolean;
  lastHighAt: number;
  belowSince: number | undefined;
}

const IDLE: SignalState = {
  active: false,
  lastHighAt: -Infinity,
  belowSince: undefined,
};

/**
 * Turns process samples into active signals with enter/exit hysteresis.
 *
 * The event loop enters on its second high sample within a minute, the heap on
 * its first: heap use is a level, not a spike. Leaving needs the sample to stay
 * below the exit threshold for the whole hold window, so a single dip between
 * spikes cannot restore traffic the next spike would refuse again.
 */
export class ProcessPressurePolicy {
  private readonly eventLoop: SignalState = { ...IDLE };
  private readonly heap: SignalState = { ...IDLE };

  constructor(private readonly thresholds: ProcessPressureThresholds) {}

  isEnabled(): boolean {
    return (
      this.thresholds.eventLoopEnterMs > 0 || this.thresholds.heapEnterRatio > 0
    );
  }

  observe(sample: ProcessPressureSample, nowMs: number): ProcessPressureState {
    const minCpu = this.thresholds.eventLoopMinCpuCores;
    // CPU qualifies a stall for entry only. Recovery still needs low delay.
    const cpuQualifies =
      minCpu === 0 ||
      (Number.isFinite(sample.processCpuCores) &&
        sample.processCpuCores >= minCpu);
    return {
      event_loop: this.observeSignal(
        this.eventLoop,
        sample.eventLoopMs,
        this.thresholds.eventLoopEnterMs,
        this.thresholds.eventLoopExitMs,
        nowMs,
        EVENT_LOOP_CONFIRM_MS,
        cpuQualifies,
      ),
      heap: this.observeSignal(
        this.heap,
        sample.heapRatio,
        this.thresholds.heapEnterRatio,
        this.thresholds.heapExitRatio,
        nowMs,
      ),
    };
  }

  private observeSignal(
    state: SignalState,
    value: number,
    enter: number,
    exit: number,
    nowMs: number,
    confirmWithinMs = Infinity,
    canEnter = true,
  ): boolean {
    if (enter <= 0 || !Number.isFinite(value)) return state.active;

    if (canEnter && value >= enter) {
      state.active ||= nowMs - state.lastHighAt <= confirmWithinMs;
      state.lastHighAt = nowMs;
      state.belowSince = undefined;
      return state.active;
    }

    if (!state.active || value >= exit) {
      state.belowSince = undefined;
      return state.active;
    }

    state.belowSince ??= nowMs;
    if (nowMs - state.belowSince < this.thresholds.holdMs) return true;

    state.active = false;
    state.belowSince = undefined;
    return false;
  }
}
