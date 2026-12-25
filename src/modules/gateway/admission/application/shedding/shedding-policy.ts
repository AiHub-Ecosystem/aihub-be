export const SHEDDING_POLICY = Object.freeze({
  /** Restore the shed tier only below this share of the adaptive limit. */
  recoverBelow: 0.75,
  /** The share must stay below `recoverBelow` for this long. */
  recoverAfterMs: 20_000,
});

/** What the AI Service origins did since the previous sample. */
export interface SheddingObservation {
  /** The highest in-flight work over adaptive limit across origins. */
  readonly utilization: number;
  /**
   * A dispatch waited out its fair-share bound while its Organization was below
   * its share: the origin could not serve even fair demand (ADR-0279).
   */
  readonly starved: boolean;
}

/**
 * How much load the gateway refuses: `0` sheds nothing, `1` sheds `best-effort`.
 *
 * Full slots alone never start shedding. The fair-share queue keeps slots busy
 * on purpose and refuses each Organization's own excess, so only a wait that
 * the fair share could not serve shows real saturation (ADR-0279). `standard`
 * and `critical` routes call no AI Service, so refusing them frees no slot.
 */
export class SheddingPolicy {
  private level = 0;
  private belowSince: number | undefined;

  /**
   * Folds one sample in, and returns the level to apply now.
   *
   * Entering sheds at once; leaving needs the origins to stay below the
   * recovery share for the whole window, so a sample that merely dipped between
   * two spikes cannot restore a tier that the next spike will shed again.
   */
  observe(
    { utilization, starved }: SheddingObservation,
    nowMs: number,
  ): number {
    if (starved) {
      this.level = 1;
      this.belowSince = undefined;
      return this.level;
    }
    if (this.level === 0 || !Number.isFinite(utilization)) return this.level;

    if (utilization >= SHEDDING_POLICY.recoverBelow) {
      this.belowSince = undefined;
      return this.level;
    }

    this.belowSince ??= nowMs;
    if (nowMs - this.belowSince >= SHEDDING_POLICY.recoverAfterMs) {
      this.level = 0;
      this.belowSince = undefined;
    }
    return this.level;
  }
}
