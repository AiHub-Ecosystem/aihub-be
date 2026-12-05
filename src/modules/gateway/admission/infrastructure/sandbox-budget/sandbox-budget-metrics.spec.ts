import { Registry } from '@prometheus-io/client';

import { registerSandboxBudgetMetrics } from './sandbox-budget-metrics';

it('reads committed current-month usage at every scrape, including rollover and releases', async () => {
  const registry = new Registry();
  const metrics = registerSandboxBudgetMetrics(registry);
  let customer = 249;
  const stop = metrics.setSource(async () => ({
    customer,
    standing: 1,
    environmentLimit: 500,
    standingReserve: 100,
  }));

  expect(await registry.metrics()).toContain(
    'aihub_sandbox_dispatch_reservations{pool="environment"} 250',
  );
  customer = 0;
  expect(await registry.metrics()).toContain(
    'aihub_sandbox_dispatch_reservations{pool="environment"} 1',
  );
  expect(await registry.metrics()).toContain(
    'aihub_sandbox_dispatch_limit{pool="customer"} 400',
  );
  stop();
  expect(await registry.metrics()).not.toContain('{pool=');
});

it('omits stale usage after a failed read and resumes on recovery', async () => {
  const registry = new Registry();
  const metrics = registerSandboxBudgetMetrics(registry);
  let unavailable = false;
  metrics.setSource(async () => {
    if (unavailable) throw new Error('unavailable');
    return {
      customer: 250,
      standing: 0,
      environmentLimit: 500,
      standingReserve: 100,
    };
  });
  expect(await registry.metrics()).toContain('{pool="environment"} 250');
  unavailable = true;
  expect(await registry.metrics()).not.toContain('{pool=');
  unavailable = false;
  expect(await registry.metrics()).toContain('{pool="environment"} 250');
});

it('keeps a replacement source registered when an older owner stops', async () => {
  const registry = new Registry();
  const metrics = registerSandboxBudgetMetrics(registry);
  const stopOld = metrics.setSource(async () => ({
    customer: 9,
    standing: 0,
    environmentLimit: 500,
    standingReserve: 100,
  }));
  metrics.setSource(async () => ({
    customer: 2,
    standing: 0,
    environmentLimit: 500,
    standingReserve: 100,
  }));
  stopOld();
  expect(await registry.metrics()).toContain('{pool="environment"} 2');
});
