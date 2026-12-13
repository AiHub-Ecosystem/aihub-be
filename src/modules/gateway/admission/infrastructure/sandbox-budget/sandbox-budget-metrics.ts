import { Gauge, type Registry } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

interface SandboxBudgetSample {
  readonly customer: number;
  readonly standing: number;
  readonly environmentLimit: number;
  readonly standingReserve: number;
}

export function registerSandboxBudgetMetrics(registry: Registry): {
  setSource(source: () => Promise<SandboxBudgetSample>): () => void;
} {
  let source: (() => Promise<SandboxBudgetSample>) | undefined;
  let pending: Promise<void> | undefined;
  const usage = new Gauge({
    name: 'aihub_sandbox_dispatch_reservations',
    help: 'Reserved Sandbox dispatches in the current UTC month by pool.',
    labelNames: ['pool'],
    registers: [registry],
    collect: read,
  });
  const limit = new Gauge({
    name: 'aihub_sandbox_dispatch_limit',
    help: 'Configured Sandbox dispatch limit by pool.',
    labelNames: ['pool'],
    registers: [registry],
    collect: read,
  });

  async function read(): Promise<void> {
    const current = source;
    if (current === undefined) return Promise.resolve();
    pending ??= (async () => {
      try {
        const sample = await current();
        if (source !== current) return;
        usage.set({ pool: 'environment' }, sample.customer + sample.standing);
        usage.set({ pool: 'customer' }, sample.customer);
        usage.set({ pool: 'standing' }, sample.standing);
        limit.set({ pool: 'environment' }, sample.environmentLimit);
        limit.set(
          { pool: 'customer' },
          sample.environmentLimit - sample.standingReserve,
        );
        limit.set({ pool: 'standing' }, sample.standingReserve);
      } catch {
        if (source === current) {
          usage.reset();
          limit.reset();
        }
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  }

  return {
    setSource(next): () => void {
      source = next;
      return () => {
        if (source !== next) return;
        source = undefined;
        usage.reset();
        limit.reset();
      };
    },
  };
}

export const sandboxBudgetMetrics = registerSandboxBudgetMetrics(registry);
