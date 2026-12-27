import { Counter, Gauge, Registry } from '@prometheus-io/client';

import { registry as applicationRegistry } from '@/common/observability/metrics/registry';
import type {
  CapacityRefusalKind,
  ProcessPressureSignal,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import type { RequestTier } from '@/modules/gateway/admission/application/process-pressure/request-tier';

interface CapacityRefusalMetrics {
  readonly refusals: Counter<string>;
  readonly pressure: Gauge<string>;
  readonly starts: Counter<string>;
}

const metricsByRegistry = new WeakMap<Registry, CapacityRefusalMetrics>();

const SIGNALS: readonly ProcessPressureSignal[] = ['event_loop', 'heap'];
const TIERS: readonly RequestTier[] = ['critical', 'standard', 'best-effort'];
const DISPATCH_KINDS: readonly CapacityRefusalKind[] = [
  'fair_share',
  'ai_service_full',
];

/** Registers the bounded refusal counter and the active-signal gauges on one registry. */
export function registerCapacityRefusalMetrics(
  registry: Registry = applicationRegistry,
): CapacityRefusalMetrics {
  const existing = metricsByRegistry.get(registry);
  if (existing !== undefined) return existing;

  const refusals = new Counter({
    name: 'aihub_capacity_refusals_total',
    help: 'Shared-capacity refusals by bounded kind and request tier. Never labels an Organization.',
    labelNames: ['kind', 'tier'],
    registers: [registry],
  });
  // Zero samples let Prometheus read the first refusal after a restart.
  for (const tier of TIERS) {
    refusals.inc({ kind: 'process_pressure', tier }, 0);
  }
  // Only `best-effort` work waits for an AI Service slot.
  for (const kind of DISPATCH_KINDS) {
    refusals.inc({ kind, tier: 'best-effort' }, 0);
  }

  const pressure = new Gauge({
    name: 'aihub_process_pressure_active',
    help: 'Whether a process-pressure signal is active: 1 active, 0 recovered.',
    labelNames: ['signal'],
    registers: [registry],
  });
  // A scrape can miss a whole start and its hold; a counter cannot (ADR-0280).
  const starts = new Counter({
    name: 'aihub_process_pressure_starts_total',
    help: 'Times a process-pressure signal became active, also in count-only mode.',
    labelNames: ['signal'],
    registers: [registry],
  });
  for (const signal of SIGNALS) {
    pressure.set({ signal }, 0);
    starts.inc({ signal }, 0);
  }

  const metrics = { refusals, pressure, starts };
  metricsByRegistry.set(registry, metrics);
  return metrics;
}

export function recordCapacityRefusal(
  kind: CapacityRefusalKind,
  tier: RequestTier,
  registry: Registry = applicationRegistry,
): void {
  try {
    registerCapacityRefusalMetrics(registry).refusals.inc({ kind, tier });
  } catch {
    // An observability failure must not change the admission decision.
  }
}

export function recordPressureSignal(
  signal: ProcessPressureSignal,
  active: boolean,
  registry: Registry = applicationRegistry,
): void {
  try {
    registerCapacityRefusalMetrics(registry).pressure.set(
      { signal },
      active ? 1 : 0,
    );
  } catch {
    // Same: a failed gauge write must not stop recovery or refusal.
  }
}

export function recordPressureStart(
  signal: ProcessPressureSignal,
  registry: Registry = applicationRegistry,
): void {
  try {
    registerCapacityRefusalMetrics(registry).starts.inc({ signal });
  } catch {
    // Same: a failed count must not stop recovery or refusal.
  }
}
