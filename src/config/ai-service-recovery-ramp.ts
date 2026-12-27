import { isRecord } from '@/common/is-record';

export type AiServiceRecoveryPool = 'ai-writing' | 'ai-speaking';

export const AI_SERVICE_RECOVERY_POOLS: readonly AiServiceRecoveryPool[] = [
  'ai-writing',
  'ai-speaking',
];

export interface AiServiceRecoveryPhase {
  /** Starts admitted per second while this phase is active. */
  readonly ratePerSecond: number;
  /** Token bucket capacity; includes the allowance a phase may admit at once. */
  readonly burst: number;
  /** How long the phase must be observed before it can advance. */
  readonly minObservationMs: number;
}

export type AiServiceRecoveryPhases = Readonly<
  Partial<Record<AiServiceRecoveryPool, readonly AiServiceRecoveryPhase[]>>
>;

export type ParseAiServiceRecoveryPhasesResult =
  | { readonly ok: true; readonly phases: AiServiceRecoveryPhases | undefined }
  | { readonly ok: false };

const MAX_RATE_PER_SECOND = 1_000_000;
const MAX_BURST = 1_000_000;
const MAX_MIN_OBSERVATION_MS = 2_147_483_647;
const PHASE_KEYS = ['ratePerSecond', 'burst', 'minObservationMs'] as const;

function isPool(value: string): value is AiServiceRecoveryPool {
  return value === 'ai-writing' || value === 'ai-speaking';
}

/**
 * Parses the JSON map of pool to ramp phases. Unset or blank leaves the gate
 * off; any present value must name at least one protected pool and every phase
 * must carry a positive rate, burst and observation period.
 */
export function parseAiServiceRecoveryPhases(
  value: string | undefined,
): ParseAiServiceRecoveryPhasesResult {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return { ok: true, phases: undefined };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false };
  }
  if (!isRecord(parsed)) return { ok: false };
  const entries = Object.entries(parsed);
  if (entries.length === 0) return { ok: false };

  const phases: Partial<
    Record<AiServiceRecoveryPool, readonly AiServiceRecoveryPhase[]>
  > = {};
  for (const [pool, rawPhases] of entries) {
    if (!isPool(pool)) return { ok: false };
    if (!Array.isArray(rawPhases) || rawPhases.length === 0)
      return { ok: false };
    const list: AiServiceRecoveryPhase[] = [];
    for (const rawPhase of rawPhases) {
      if (!isRecord(rawPhase)) return { ok: false };
      if (
        Object.keys(rawPhase).some(
          (key) => !(PHASE_KEYS as readonly string[]).includes(key),
        )
      ) {
        return { ok: false };
      }
      const ratePerSecond = rawPhase['ratePerSecond'];
      const burst = rawPhase['burst'];
      const minObservationMs = rawPhase['minObservationMs'];
      if (
        typeof ratePerSecond !== 'number' ||
        !Number.isFinite(ratePerSecond) ||
        ratePerSecond <= 0 ||
        ratePerSecond > MAX_RATE_PER_SECOND
      ) {
        return { ok: false };
      }
      if (
        typeof burst !== 'number' ||
        !Number.isSafeInteger(burst) ||
        burst < 1 ||
        burst > MAX_BURST
      ) {
        return { ok: false };
      }
      if (
        typeof minObservationMs !== 'number' ||
        !Number.isSafeInteger(minObservationMs) ||
        minObservationMs < 1 ||
        minObservationMs > MAX_MIN_OBSERVATION_MS
      ) {
        return { ok: false };
      }
      list.push(Object.freeze({ ratePerSecond, burst, minObservationMs }));
    }
    phases[pool] = Object.freeze(list);
  }
  return { ok: true, phases: Object.freeze(phases) };
}
