import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import {
  Counter,
  Gauge,
  Histogram,
  type Registry,
} from '@prometheus-io/client';

import { registry as sharedRegistry } from '@/common/observability/metrics/metrics';
import type { FairQueueDepthSample } from '@/modules/gateway/dispatch/application/policy/dispatch-fair-share';

export interface DownstreamConcurrencySample {
  readonly origin: string;
  readonly limit: number;
  /**
   * Effective shedding denominator when single-Organization drain exceeds a
   * lowered target's share; omitted when callers do not distinguish it from `limit`.
   */
  readonly sheddingDenominator?: number;
  /** Fair-share waits this origin failed to serve within a share, ever rising. */
  readonly starvedWaits?: number;
  readonly inFlight: number;
  readonly rttMinMs: number;
  readonly rttAvgMs: number;
}

type DownstreamConcurrencySource = () => readonly DownstreamConcurrencySample[];

let downstreamConcurrencySource: DownstreamConcurrencySource | undefined;

function makeGauge(
  registry: Registry,
  name: string,
  help: string,
  value: 'limit' | 'rttMinMs' | 'rttAvgMs',
): Gauge<'origin'> {
  return new Gauge({
    name,
    help,
    labelNames: ['origin'],
    registers: [registry],
    collect() {
      readDownstreamConcurrency(this, value);
    },
  });
}

const concurrencyLimit = makeGauge(
  sharedRegistry,
  'aihub_downstream_concurrency_limit',
  'Adaptive concurrency limit for each configured downstream origin.',
  'limit',
);
const rttMinSeconds = makeGauge(
  sharedRegistry,
  'aihub_downstream_rtt_min_seconds',
  'Long-term exponentially smoothed round-trip time baseline in seconds per configured downstream origin.',
  'rttMinMs',
);
const rttAvgSeconds = makeGauge(
  sharedRegistry,
  'aihub_downstream_rtt_avg_seconds',
  'Exponentially weighted average round-trip time in seconds per configured downstream origin, including in-flight requests.',
  'rttAvgMs',
);

const limitDropped = new Counter({
  name: 'aihub_downstream_limit_dropped_total',
  help: 'Downstream requests refused because the adaptive concurrency limit was already reached, by configured origin.',
  labelNames: ['origin'],
  registers: [sharedRegistry],
});

function readDownstreamConcurrency(
  gauge: Gauge<'origin'>,
  value: 'limit' | 'rttMinMs' | 'rttAvgMs',
): void {
  gauge.reset();
  try {
    for (const sample of downstreamConcurrencySource?.() ?? []) {
      gauge.set(
        { origin: sample.origin },
        value === 'limit' ? sample.limit : sample[value] / 1000,
      );
    }
  } catch {
    gauge.reset();
  }
}

export function setDownstreamConcurrencySource(
  source: DownstreamConcurrencySource | undefined,
): void {
  downstreamConcurrencySource = source;
  if (source === undefined) {
    concurrencyLimit.reset();
    rttMinSeconds.reset();
    rttAvgSeconds.reset();
  }
}

export { sharedRegistry as registry };

export function recordDownstreamLimitDropped(origin: string): void {
  limitDropped.inc({ origin });
}

type FairQueueDepthSource = () => readonly FairQueueDepthSample[];

let fairQueueDepthSource: FairQueueDepthSource | undefined;

new Gauge({
  name: 'aihub_dispatch_fair_queue_depth',
  help: 'Dispatches waiting for their AI Service Dispatch Fair Share, by origin and Environment.',
  labelNames: ['origin', 'environment'],
  registers: [sharedRegistry],
  collect() {
    this.reset();
    try {
      for (const sample of fairQueueDepthSource?.() ?? []) {
        this.set(
          { origin: sample.origin, environment: sample.environment },
          sample.queued,
        );
      }
    } catch {
      this.reset();
    }
  },
});

const fairQueueWait = new Histogram({
  name: 'aihub_dispatch_fair_queue_wait_seconds',
  help: 'Time a dispatch waited for its AI Service Dispatch Fair Share before admission or refusal, by origin and Environment.',
  labelNames: ['origin', 'environment'],
  buckets: [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2],
  registers: [sharedRegistry],
});

export function setFairQueueDepthSource(
  source: FairQueueDepthSource | undefined,
): void {
  fairQueueDepthSource = source;
}

export function recordFairQueueWait(
  origin: string,
  environment: AihubEnvironment | 'unknown',
  seconds: number,
): void {
  fairQueueWait.observe({ origin, environment }, seconds);
}
