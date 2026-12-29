import { Registry } from '@prometheus-io/client';

import {
  recordCapacityRefusal,
  recordPressureEventLoopCpu,
  recordPressureSignal,
  recordPressureStart,
  registerCapacityRefusalMetrics,
} from './capacity-refusal-metrics';

describe('capacity refusal metrics', () => {
  it('exposes the active pressure signals as 0/1 gauges', async () => {
    const registry = new Registry();

    recordPressureSignal('event_loop', true, registry);
    recordPressureSignal('heap', false, registry);

    const payload = await registry.metrics();
    expect(payload).toMatch(
      /aihub_process_pressure_active\{signal="event_loop"\} 1/,
    );
    expect(payload).toMatch(/aihub_process_pressure_active\{signal="heap"\} 0/);
  });

  it('counts pressure starts from a zero sample', async () => {
    const registry = new Registry();

    recordPressureStart('event_loop', registry);

    const payload = await registry.metrics();
    expect(payload).toMatch(
      /aihub_process_pressure_starts_total\{signal="event_loop"\} 1/,
    );
    expect(payload).toMatch(
      /aihub_process_pressure_starts_total\{signal="heap"\} 0/,
    );
  });

  it('records event-loop pressure CPU in a bounded histogram without labels', async () => {
    const registry = new Registry();

    recordPressureEventLoopCpu(0.013, registry);

    const payload = await registry.metrics();
    expect(payload).toMatch(
      /aihub_process_pressure_event_loop_cpu_cores_bucket\{le="0.025"\} 1/,
    );
    expect(payload).toMatch(
      /aihub_process_pressure_event_loop_cpu_cores_sum 0.013/,
    );
    expect(payload).toMatch(
      /aihub_process_pressure_event_loop_cpu_cores_count 1/,
    );
  });

  it('counts one refusal once and stays stable across concurrent scrapes', async () => {
    const registry = new Registry();

    recordCapacityRefusal('process_pressure', 'best-effort', registry);
    recordCapacityRefusal('process_pressure', 'best-effort', registry);

    const scrapes = await Promise.all(
      Array.from({ length: 8 }, () => registry.metrics()),
    );
    const payload = scrapes.at(-1) ?? '';

    expect(payload).toMatch(
      /aihub_capacity_refusals_total\{kind="process_pressure",tier="best-effort"\} 2/,
    );
    expect(payload).toMatch(
      /aihub_capacity_refusals_total\{kind="process_pressure",tier="standard"\} 0/,
    );
    expect(new Set(scrapes).size).toBe(1);
  });

  it('starts every series the refusal alert reads at zero', async () => {
    const registry = new Registry();

    registerCapacityRefusalMetrics(registry);

    const payload = await registry.metrics();
    for (const kind of ['process_pressure', 'fair_share', 'ai_service_full']) {
      expect(payload).toContain(
        `aihub_capacity_refusals_total{kind="${kind}",tier="best-effort"} 0`,
      );
    }
  });
});
