import { getMetrics } from '@/common/observability/metrics/metrics';
import { setDownstreamPoolStatsSource } from './downstream-pool-metrics';

describe('downstream pool metrics', () => {
  afterEach(() => {
    setDownstreamPoolStatsSource(undefined);
  });

  it('publishes active requests, connections, and the pool ceiling', async () => {
    setDownstreamPoolStatsSource(() => [
      {
        origin: 'https://ai-writing.test',
        queued: 3,
        active: 2,
        connections: 4,
        connectionLimit: 20,
      },
    ]);

    const payload = await getMetrics();

    expect(payload).toContain(
      'aihub_downstream_pool_queued{origin="https://ai-writing.test"} 3',
    );
    expect(payload).toContain(
      'aihub_downstream_pool_active{origin="https://ai-writing.test"} 2',
    );
    expect(payload).toContain(
      'aihub_downstream_pool_connections{origin="https://ai-writing.test"} 4',
    );
    expect(payload).toContain(
      'aihub_downstream_pool_connection_limit{origin="https://ai-writing.test"} 20',
    );
  });

  it('reports failed reads and recovers without publishing false zero values', async () => {
    let healthy = true;
    let reads = 0;
    setDownstreamPoolStatsSource(() => {
      reads += 1;
      if (!healthy) throw new Error('pool stats unavailable');
      return [
        {
          origin: 'https://ai-writing.test',
          queued: 1,
          active: 2,
          connections: 3,
          connectionLimit: 20,
        },
      ];
    });
    const healthyPayload = await getMetrics();
    const failuresBefore = Number(
      healthyPayload.match(
        /aihub_metrics_collector_runs_total\{collector="downstream_pool",outcome="failure"\} (\d+)/,
      )?.[1] ?? 0,
    );

    healthy = false;
    const failedPayload = await getMetrics();
    expect(reads).toBe(2);
    expect(failedPayload).not.toContain('aihub_downstream_pool_active{');
    expect(failedPayload).not.toContain('aihub_downstream_pool_queued{');
    expect(failedPayload).toContain(
      `aihub_metrics_collector_runs_total{collector="downstream_pool",outcome="failure"} ${failuresBefore + 1}`,
    );

    healthy = true;
    expect(await getMetrics()).toContain(
      'aihub_downstream_pool_active{origin="https://ai-writing.test"} 2',
    );
  });
});
