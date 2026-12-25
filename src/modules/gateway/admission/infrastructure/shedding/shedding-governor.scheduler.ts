import type { BeforeApplicationShutdown, OnModuleInit } from '@nestjs/common';

import { JitteredTimer } from '@/common/time/jittered-timer';
import { SheddingPolicy } from '@/modules/gateway/admission/application/shedding/shedding-policy';
import type { DownstreamConcurrencySample } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-concurrency-metrics';
import type { SheddingLevelStore } from './shedding-level.store';
import { setSheddingLevelMetric } from './shedding-metrics';

/** Fast enough to shed soon after the fair share fails, cheap enough to run on every instance. */
const SAMPLE_INTERVAL_MS = 1_000;

/**
 * The highest `inFlight / limit` across origins: the one origin closest to
 * refusing work is what the host must not be pushed further past.
 */
function peakUtilization(
  samples: readonly DownstreamConcurrencySample[],
): number {
  return samples.reduce((peak, sample) => {
    const rawLimit = sample.sheddingDenominator ?? sample.limit;
    const limit = sample.limit > 0 && rawLimit > 0 ? rawLimit : 0;
    const utilization = limit === 0 ? 0 : sample.inFlight / limit;
    return Math.max(peak, utilization);
  }, 0);
}

/**
 * Turns fair-share waits the AI Service origins could not serve into a shedding
 * level (#1591, ADR-0173, ADR-0279).
 *
 * The policy lives in the application layer and is pure; this timer only reads
 * the sample, folds it in, and writes the result where the request hook reads
 * it. The sample is local, so each instance decides from its own view of the
 * host; the shared level store makes the higher decision win across peers.
 */
export class SheddingGovernorScheduler
  implements OnModuleInit, BeforeApplicationShutdown
{
  private readonly policy = new SheddingPolicy();
  private readonly timer: JitteredTimer;
  private readonly startupAbort = new AbortController();
  private readonly pendingOperations = new Set<Promise<void>>();
  private startup = Promise.resolve();
  private starvedWaits = 0;
  private readingSharedLevel = false;
  private stopping = false;

  constructor(
    private readonly snapshot: () => readonly DownstreamConcurrencySample[],
    private readonly level: SheddingLevelStore,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.timer = new JitteredTimer(() => this.runPass(), SAMPLE_INTERVAL_MS);
  }

  onModuleInit(): void {
    this.startup = (async () => {
      const ready = await this.level.waitUntilReady(this.startupAbort.signal);
      if (ready && !this.stopping) this.timer.start(0);
    })();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    this.timer.stop();
    this.startupAbort.abort();
    await this.startup;
    await Promise.all(this.pendingOperations);
  }

  /** One decision pass, exposed so a test can drive it without the timer. */
  runPass(): void {
    if (this.stopping) return;

    const samples = this.snapshot();
    const starvedWaits = samples.reduce(
      (total, sample) => total + (sample.starvedWaits ?? 0),
      0,
    );
    const starved = starvedWaits > this.starvedWaits;
    this.starvedWaits = starvedWaits;
    const next = this.policy.observe(
      { utilization: peakUtilization(samples), starved },
      this.now(),
    );
    this.track(this.level.setLocal(next));
    // The gauge reports the level this instance applies, which is the higher of
    // its own decision and a peer's; a peer shedding alone must still show.
    setSheddingLevelMetric(this.level.current());
    this.readSharedLevel();
  }

  private track(operation: Promise<void>): void {
    this.pendingOperations.add(operation);
    void operation.then(
      () => this.pendingOperations.delete(operation),
      () => this.pendingOperations.delete(operation),
    );
  }

  private readSharedLevel(): void {
    if (this.stopping || this.readingSharedLevel) return;
    this.readingSharedLevel = true;
    const operation = this.level
      .refresh()
      // A peer's level raises what this instance applies, so the gauge moves
      // with the read rather than a pass later.
      .then(() => setSheddingLevelMetric(this.level.current()))
      .finally(() => {
        this.readingSharedLevel = false;
      });
    this.track(operation);
  }
}
