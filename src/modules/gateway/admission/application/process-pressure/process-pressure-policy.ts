import type {
  ProcessPressureSample,
  ProcessPressureSignal,
} from './process-pressure.port';

/** Measured thresholds; a zero enter threshold disables its signal. */
export interface ProcessPressureThresholds {
  readonly eventLoopEnterMs: number;
  readonly eventLoopExitMs: number;
  readonly heapEnterRatio: number;
  readonly heapExitRatio: number;
  readonly holdMs: number;
}

export type ProcessPressureState = Readonly<
  Record<ProcessPressureSignal, boolean>
>;

interface SignalState {
  active: boolean;
  belowSince: number | undefined;
}

const IDLE: SignalState = { active: false, belowSince: undefined };

/**
 * Turns process samples into active signals with enter/exit hysteresis.
 *
 * Entering is immediate: one sample over the calibrated threshold means the
 * process is already strained. Leaving needs the sample to stay below the exit
 * threshold for the whole hold window, so a single dip between spikes cannot
 * restore traffic the next spike would refuse again.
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
    return {
      event_loop: this.observeSignal(
        this.eventLoop,
        sample.eventLoopMs,
        this.thresholds.eventLoopEnterMs,
        this.thresholds.eventLoopExitMs,
        nowMs,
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
  ): boolean {
    if (enter <= 0 || !Number.isFinite(value)) return state.active;

    if (value >= enter) {
      state.active = true;
      state.belowSince = undefined;
      return true;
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
