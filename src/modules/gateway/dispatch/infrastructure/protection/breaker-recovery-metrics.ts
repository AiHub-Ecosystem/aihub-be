import { Counter, Gauge, type Registry } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import { AI_SERVICE_RECOVERY_POOLS } from '@/config/ai-service-recovery-ramp';
import type { AiServiceRecoveryCoordinatorSnapshot } from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';

type SnapshotSource = () => Promise<
  readonly AiServiceRecoveryCoordinatorSnapshot[]
>;

const breakerRecoveryAdmittedTotal = new Counter({
  name: 'aihub_breaker_recovery_admitted_total',
  help: 'AI Service starts admitted through the shared recovery ramp, by capacity pool.',
  labelNames: ['downstream'],
  registers: [registry],
});

// A zero sample lets the warning compare rates from the first scrape.
for (const downstream of AI_SERVICE_RECOVERY_POOLS) {
  breakerRecoveryAdmittedTotal.inc({ downstream }, 0);
}

export function recordBreakerRecoveryAdmission(
  downstream: (typeof AI_SERVICE_RECOVERY_POOLS)[number],
): void {
  breakerRecoveryAdmittedTotal.inc({ downstream });
}

export interface BreakerRecoveryCoordinatorMetrics {
  setSource(source: SnapshotSource | undefined): void;
}

/**
 * Coordinator gauges come from shared Redis state rather than this process's
 * own counter, so a draining slot's admissions still count during overlap.
 */
function coordinatorGauge(
  target: Registry,
  name: string,
  help: string,
  load: () => Promise<
    readonly AiServiceRecoveryCoordinatorSnapshot[] | undefined
  >,
  valueOf: (sample: AiServiceRecoveryCoordinatorSnapshot) => number,
): Gauge<'downstream'> {
  return new Gauge<'downstream'>({
    name,
    help,
    labelNames: ['downstream'],
    registers: [target],
    async collect() {
      const samples = await load();
      // A failed snapshot exposes no samples for this scrape: a zero would
      // read as a counter reset and invent a huge increase on the next one.
      this.reset();
      if (samples === undefined) return;
      for (const downstream of AI_SERVICE_RECOVERY_POOLS) {
        const sample = samples.find(
          (candidate) => candidate.downstream === downstream,
        );
        if (sample !== undefined) this.set({ downstream }, valueOf(sample));
      }
    },
  });
}

export function registerBreakerRecoveryCoordinatorMetrics(
  target: Registry,
): BreakerRecoveryCoordinatorMetrics {
  let source: SnapshotSource | undefined;
  let pending:
    | Promise<readonly AiServiceRecoveryCoordinatorSnapshot[] | undefined>
    | undefined;

  const load = async (): Promise<
    readonly AiServiceRecoveryCoordinatorSnapshot[] | undefined
  > => {
    pending ??= (async () => {
      try {
        return await source?.();
      } catch {
        return undefined;
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  };

  coordinatorGauge(
    target,
    'aihub_breaker_recovery_coordinator_admitted_total',
    'Cumulative starts admitted during a recovery phase through the shared coordinator, by capacity pool.',
    load,
    (sample) => sample.admittedTotal,
  );
  coordinatorGauge(
    target,
    'aihub_breaker_recovery_active',
    'Whether the shared recovery ramp is pacing this capacity pool: 1 during a phase, 0 at steady admission.',
    load,
    (sample) => (sample.active ? 1 : 0),
  );
  coordinatorGauge(
    target,
    'aihub_breaker_recovery_phase_rate_per_second',
    'Configured starts per second of the active recovery ramp phase, by capacity pool.',
    load,
    (sample) => sample.ratePerSecond,
  );
  coordinatorGauge(
    target,
    'aihub_breaker_recovery_phase_burst',
    'Configured burst of the active recovery ramp phase, by capacity pool.',
    load,
    (sample) => sample.burst,
  );

  return {
    setSource: (nextSource) => {
      source = nextSource;
    },
  };
}

const coordinatorMetrics = registerBreakerRecoveryCoordinatorMetrics(registry);

export function setBreakerRecoveryCoordinatorSource(
  source: SnapshotSource | undefined,
): void {
  coordinatorMetrics.setSource(source);
}
