import { OPERATION_IDS } from '@/catalog/operations/operation-id';
import { getMetrics } from '@/common/observability/metrics/metrics';
import type { PostgresRawRow } from '@/modules/persistence/persistence.module';
import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';
import { sample } from '../../../../../../test/support/metrics/metric-sample';
import { PostgresQuotaUnverifiedRepository } from './postgres-quota-unverified.repository';
import { QuotaUnverifiedMetricsRegistrar } from './quota-unverified-metrics.registrar';

const METRIC = 'aihub_quota_unverified_records';

function registrarReading(query: () => Promise<readonly PostgresRawRow[]>) {
  return new QuotaUnverifiedMetricsRegistrar(
    new PostgresQuotaUnverifiedRepository(
      prismaFromLegacyUnsafe({ $queryRawUnsafe: query }),
    ),
  );
}

async function seriesCount(): Promise<number> {
  return (await getMetrics())
    .split('\n')
    .filter((line) => line.startsWith(`${METRIC}{`)).length;
}

describe('quota unverified metrics (#1971)', () => {
  let registrar: QuotaUnverifiedMetricsRegistrar | undefined;

  function start(query: () => Promise<readonly PostgresRawRow[]>): void {
    registrar = registrarReading(query);
    registrar.onModuleInit();
  }

  afterEach(() => {
    registrar?.onModuleDestroy();
  });

  it('exports the count per operation and hard stop, read at scrape time', async () => {
    let count = 2n;
    start(async () => [
      {
        operation: 'writing.task1.grade',
        hard_stop: false,
        unverified_count: count,
      },
      {
        operation: 'writing.task1.grade',
        hard_stop: true,
        unverified_count: 5n,
      },
    ]);
    const billed = { operation: 'writing.task1.grade', hard_stop: 'false' };

    expect(await sample(METRIC, billed)).toBe('2');
    expect(await sample(METRIC, { ...billed, hard_stop: 'true' })).toBe('5');

    count = 3n;
    expect(await sample(METRIC, billed)).toBe('3');
  });

  it('exports zero for every operation and hard stop pair without records', async () => {
    start(async () => []);

    for (const operation of OPERATION_IDS) {
      expect(await sample(METRIC, { operation, hard_stop: 'false' })).toBe('0');
      expect(await sample(METRIC, { operation, hard_stop: 'true' })).toBe('0');
    }
    expect(await seriesCount()).toBe(OPERATION_IDS.length * 2);
  });

  it('keeps records of a retired operation under a bounded label', async () => {
    start(async () => [
      { operation: 'other', hard_stop: false, unverified_count: 4n },
    ]);

    expect(
      await sample(METRIC, { operation: 'other', hard_stop: 'false' }),
    ).toBe('4');
  });

  it('drops every series when the query fails, instead of a stale count or zero', async () => {
    let failing = false;
    start(async () => {
      if (failing) throw new Error('database unavailable');
      return [];
    });
    expect(await seriesCount()).toBeGreaterThan(0);

    failing = true;
    expect(await seriesCount()).toBe(0);

    failing = false;
    expect(await seriesCount()).toBeGreaterThan(0);
  });

  it.each([
    [
      'an unknown operation',
      { operation: 'org_leaked', hard_stop: false, unverified_count: 1n },
    ],
    [
      'no hard stop value',
      { operation: 'other', hard_stop: null, unverified_count: 1n },
    ],
    [
      'a malformed count',
      { operation: 'other', hard_stop: false, unverified_count: '1e3' },
    ],
  ])('drops every series on a row with %s', async (_, row) => {
    start(async () => [row]);

    expect(await seriesCount()).toBe(0);
  });

  it('answers overlapping scrapes from one query', async () => {
    let queries = 0;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    start(async () => {
      queries += 1;
      await gate;
      return [];
    });

    const scrapes = [getMetrics(), getMetrics()];
    release();
    await Promise.all(scrapes);

    expect(queries).toBe(1);
  });

  it('drops every series once the module stops', async () => {
    start(async () => []);
    expect(await seriesCount()).toBeGreaterThan(0);

    registrar?.onModuleDestroy();
    expect(await seriesCount()).toBe(0);
  });
});
