import { Registry } from '@prometheus-io/client';

import { registerProcessRuntimeMetrics } from './process-runtime-metrics';

async function readGauge(registry: Registry, name: string): Promise<number> {
  const payload = await registry.metrics();
  return Number(new RegExp(`^${name} (\\S+)$`, 'm').exec(payload)?.[1]);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('registerProcessRuntimeMetrics', () => {
  it('reports the longest stall since the previous scrape, then forgets it', async () => {
    const registry = new Registry();
    registerProcessRuntimeMetrics(registry);
    await wait(100); // real-timer-ok: the monitor samples the real event loop

    const stalledUntil = Date.now() + 400;
    while (Date.now() < stalledUntil);
    await wait(100); // real-timer-ok: the monitor samples the real event loop

    const max = 'aihub_event_loop_lag_max_seconds';
    expect(await readGauge(registry, max)).toBeGreaterThanOrEqual(0.35);
    await wait(100); // real-timer-ok: the monitor samples the real event loop
    expect(await readGauge(registry, max)).toBeLessThan(0.35);
  });
});
