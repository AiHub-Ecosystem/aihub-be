import type { RequestTier } from './request-tier';

/** The pressure signals a refusal may be attributed to, as bounded metric values. */
export type ProcessPressureSignal = 'event_loop' | 'heap';

/** One raw observation of the local process. */
export interface ProcessPressureSample {
  /** Windowed p99 event-loop delay, in milliseconds. */
  readonly eventLoopMs: number;
  /** V8 heap used over the heap limit, in `[0, 1]`. */
  readonly heapRatio: number;
  /** Process CPU cores used during this sample interval, where `1` is one core. */
  readonly processCpuCores: number;
}

/**
 * Whether the local process is under pressure now, as the request paths read it.
 *
 * Reads are served from memory refreshed by the governor's timer, so a refusal
 * never measures anything inline and never waits on I/O.
 */
export interface ProcessPressurePort {
  hasActiveSignal(): boolean;
}

export const PROCESS_PRESSURE = Symbol('PROCESS_PRESSURE');

/**
 * Bounded refusal reasons; never an Organization label (ADR-0255 section 13).
 *
 * `fair_share` is work over its Organization's share of an AI Service, and
 * `ai_service_full` is work within that share that found no free slot.
 */
export type CapacityRefusalKind =
  | 'process_pressure'
  | 'fair_share'
  | 'ai_service_full';

/** Attributes one refusal once, wherever it was decided. */
export type CapacityRefusalRecorder = (
  kind: CapacityRefusalKind,
  tier: RequestTier,
) => void;

export const CAPACITY_REFUSAL_RECORDER = Symbol('CAPACITY_REFUSAL_RECORDER');
