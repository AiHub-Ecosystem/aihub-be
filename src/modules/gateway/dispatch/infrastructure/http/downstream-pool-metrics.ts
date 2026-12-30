import { performance } from 'node:perf_hooks';

import { Gauge } from '@prometheus-io/client';

import {
  recordMetricsCollectorRun,
  registry,
} from '@/common/observability/metrics/metrics';
import { registerMetricsRefresh } from '@/common/observability/metrics/metrics-refresh';

export interface DownstreamPoolSample {
  readonly origin: string;
  readonly queued: number;
  readonly active: number;
  readonly connections: number;
  readonly connectionLimit: number;
}

type DownstreamPoolStatsSource = () => readonly DownstreamPoolSample[];

let downstreamPoolStatsSource: DownstreamPoolStatsSource | undefined;

const downstreamPoolQueued = new Gauge({
  name: 'aihub_downstream_pool_queued',
  help: 'Requests queued in each configured downstream HTTP connection pool.',
  labelNames: ['origin'],
  registers: [registry],
});

const downstreamPoolActive = new Gauge({
  name: 'aihub_downstream_pool_active',
  help: 'Active requests in each configured downstream HTTP connection pool.',
  labelNames: ['origin'],
  registers: [registry],
});

const downstreamPoolConnections = new Gauge({
  name: 'aihub_downstream_pool_connections',
  help: 'Open connections in each configured downstream HTTP connection pool.',
  labelNames: ['origin'],
  registers: [registry],
});

const downstreamPoolConnectionLimit = new Gauge({
  name: 'aihub_downstream_pool_connection_limit',
  help: 'Configured connection ceiling per downstream HTTP pool origin.',
  labelNames: ['origin'],
  registers: [registry],
});

function resetDownstreamPoolStats(): void {
  downstreamPoolQueued.reset();
  downstreamPoolActive.reset();
  downstreamPoolConnections.reset();
  downstreamPoolConnectionLimit.reset();
}

function refreshDownstreamPoolStats(): void {
  const source = downstreamPoolStatsSource;
  if (source === undefined) return;
  const startedAt = performance.now();
  resetDownstreamPoolStats();
  try {
    for (const sample of source()) {
      const labels = { origin: sample.origin };
      downstreamPoolQueued.set(labels, sample.queued);
      downstreamPoolActive.set(labels, sample.active);
      downstreamPoolConnections.set(labels, sample.connections);
      downstreamPoolConnectionLimit.set(labels, sample.connectionLimit);
    }
    recordMetricsCollectorRun(
      'downstream_pool',
      'success',
      performance.now() - startedAt,
    );
  } catch {
    resetDownstreamPoolStats();
    recordMetricsCollectorRun(
      'downstream_pool',
      'failure',
      performance.now() - startedAt,
    );
  }
}

registerMetricsRefresh(refreshDownstreamPoolStats);

export function setDownstreamPoolStatsSource(
  source: DownstreamPoolStatsSource | undefined,
): void {
  downstreamPoolStatsSource = source;
  if (source === undefined) resetDownstreamPoolStats();
}
