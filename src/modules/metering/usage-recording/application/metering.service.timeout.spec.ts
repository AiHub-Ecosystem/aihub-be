import {
  FakeFailureLogger,
  FakeQuotaCounter,
  FakeTelemetry,
  FakeUsageRepository,
  INERT_QUOTA_COUNTER,
  input,
} from '../../../../../test/support/metering/metering.service.spec-support';
import { METERING_WRITE_TIMEOUT_MS, MeteringService } from './metering.service';
import type { UsageRecord } from './ports/usage-repository.port';

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}

function createDeferred(): Deferred {
  let resolvePromise: (() => void) | undefined;
  let rejectPromise: ((error: Error) => void) | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: () => resolvePromise?.(),
    reject: (error: Error) => rejectPromise?.(error),
  };
}

async function flushBackground(): Promise<void> {
  // Multiple microtask turns drain the chained await calls inside followTimedOutWrite.
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
}

describe('MeteringService', () => {
  it('stops waiting at the timeout bound without reporting an immediate loss', async () => {
    const repository = new FakeUsageRepository();
    repository.delayMs = METERING_WRITE_TIMEOUT_MS * 3;
    const logger = new FakeFailureLogger();
    const telemetry = new FakeTelemetry();
    const service = new MeteringService(
      repository,
      logger,
      INERT_QUOTA_COUNTER,
      undefined,
      telemetry,
    );
    const startedAt = performance.now();

    const result = await service.finalize(input);

    const elapsedMs = performance.now() - startedAt;
    expect(result).toBe('timeout');
    // The request path is bounded; it does not wait the full 3x delay.
    expect(elapsedMs).toBeLessThan(METERING_WRITE_TIMEOUT_MS * 2);
    // The race was lost, so the record has not landed within the bound.
    expect(repository.records).toHaveLength(0);
    expect(telemetry.durations).toEqual([
      expect.objectContaining({ outcome: 'timeout' }),
    ]);
    expect(telemetry.failures).toEqual([]);
    expect(logger.records).toHaveLength(0);
    expect(logger.reasons).toEqual([]);
  });

  it('reports a slow-but-landed insert duration as timeout with no loss', async () => {
    const repository = new FakeUsageRepository();
    repository.delayMs = METERING_WRITE_TIMEOUT_MS + 50;
    const logger = new FakeFailureLogger();
    const telemetry = new FakeTelemetry();
    const service = new MeteringService(
      repository,
      logger,
      INERT_QUOTA_COUNTER,
      undefined,
      telemetry,
    );

    await service.finalize(input);

    expect(telemetry.durations).toEqual(
      expect.arrayContaining([expect.objectContaining({ outcome: 'timeout' })]),
    );
    expect(telemetry.failures).toEqual([]);
    // The insert still lands late; the bound only stops the caller waiting.
    // real-timer-ok: the test measures a real metering deadline against a late write
    await new Promise((resolve) =>
      setTimeout(resolve, METERING_WRITE_TIMEOUT_MS + 100),
    );
    expect(repository.records).toHaveLength(1);
    expect(telemetry.failures).toEqual([]);
    expect(logger.records).toHaveLength(0);
    expect(logger.reasons).toEqual([]);
  });

  it('counts a rejected insert as error, not timeout', async () => {
    const repository = new FakeUsageRepository();
    repository.shouldFail = true;
    const telemetry = new FakeTelemetry();
    const logger = new FakeFailureLogger();
    const service = new MeteringService(
      repository,
      logger,
      INERT_QUOTA_COUNTER,
      undefined,
      telemetry,
    );

    await service.finalize(input);

    expect(telemetry.durations).toEqual([
      expect.objectContaining({ outcome: 'error' }),
    ]);
    expect(telemetry.failures).toEqual(['error']);
    expect(logger.reasons).toEqual(['error']);
  });

  it('never lets a metering write failure change the caller result', async () => {
    const slow = new FakeUsageRepository();
    slow.delayMs = METERING_WRITE_TIMEOUT_MS * 3;
    const slowService = new MeteringService(
      slow,
      undefined,
      INERT_QUOTA_COUNTER,
    );
    await expect(slowService.finalize(input)).resolves.toBe('timeout');

    const failing = new FakeUsageRepository();
    failing.shouldFail = true;
    const failingService = new MeteringService(
      failing,
      undefined,
      INERT_QUOTA_COUNTER,
    );
    await expect(failingService.finalize(input)).resolves.toBe('failed');
  });

  describe('background follow-up after timeout (#2605)', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    function setup(
      onInsert: (record: UsageRecord, attempt: number) => Promise<void>,
    ) {
      const repository = new FakeUsageRepository();
      repository.onInsert = onInsert;
      const logger = new FakeFailureLogger();
      const telemetry = new FakeTelemetry();
      const quota = new FakeQuotaCounter();
      const service = new MeteringService(
        repository,
        logger,
        quota,
        undefined,
        telemetry,
      );
      return { repository, logger, telemetry, quota, service };
    }

    async function finalizeToTimeout(service: MeteringService) {
      const pending = service.finalize({ ...input, quotaTracked: true });
      await flushBackground();
      await jest.advanceTimersByTimeAsync(METERING_WRITE_TIMEOUT_MS);
      return pending;
    }

    function expectNoLoss(
      state: ReturnType<typeof setup>,
      attempts: number,
      records: number,
    ): void {
      expect(state.repository.attempts).toBe(attempts);
      expect(state.repository.records).toHaveLength(records);
      expect(state.telemetry.failures).toEqual([]);
      expect(state.logger.records).toEqual([]);
      expect(state.quota.releases).toEqual([]);
    }

    it('reports no loss and keeps the quota unit when a timed-out insert lands late', async () => {
      const firstInsert = createDeferred();
      const state = setup(async (record) => {
        await firstInsert.promise;
        state.repository.records.push(record);
      });

      await expect(finalizeToTimeout(state.service)).resolves.toBe('timeout');
      expect(state.telemetry.durations).toEqual([
        expect.objectContaining({ outcome: 'timeout' }),
      ]);
      expectNoLoss(state, 1, 0);

      firstInsert.resolve();
      await flushBackground();

      expectNoLoss(state, 1, 1);
    });

    it('repeats once after a late failure and reports no loss when the repeat lands', async () => {
      const firstInsert = createDeferred();
      const secondInsert = createDeferred();
      const state = setup(async (record, attempt) => {
        if (attempt === 1) {
          await firstInsert.promise;
          return;
        }
        await secondInsert.promise;
        state.repository.records.push(record);
      });

      await expect(finalizeToTimeout(state.service)).resolves.toBe('timeout');
      firstInsert.reject(new Error('late insert failure'));
      await flushBackground();
      expectNoLoss(state, 2, 0);

      secondInsert.resolve();
      await flushBackground();

      expectNoLoss(state, 2, 1);
      expect(state.telemetry.durations).toEqual([
        expect.objectContaining({ outcome: 'timeout' }),
      ]);
    });

    it('reports one timeout loss and releases the counted unit when both late insert and repeat fail', async () => {
      const firstInsert = createDeferred();
      const secondInsert = createDeferred();
      const state = setup(async (_record, attempt) => {
        await (attempt === 1 ? firstInsert.promise : secondInsert.promise);
      });

      await expect(finalizeToTimeout(state.service)).resolves.toBe('timeout');
      firstInsert.reject(new Error('late insert failure'));
      await flushBackground();
      expectNoLoss(state, 2, 0);

      secondInsert.reject(new Error('repeat insert failure'));
      await flushBackground();

      expect(state.repository.attempts).toBe(2);
      expect(state.telemetry.durations).toEqual([
        expect.objectContaining({ outcome: 'timeout' }),
      ]);
      expect(state.telemetry.failures).toEqual(['timeout']);
      expect(state.logger.records).toHaveLength(1);
      expect(state.logger.records[0]?.requestId).toBe(input.requestId);
      expect(state.logger.reasons).toEqual(['timeout']);
      expect(state.quota.releases).toEqual([input.requestId]);
    });

    it('does not release a quota unit that this finalization did not count', async () => {
      const firstInsert = createDeferred();
      const { repository, logger, telemetry, quota, service } = setup(
        async (_record, attempt) => {
          if (attempt === 1) {
            await firstInsert.promise;
            return;
          }
          throw new Error('repeat insert failure');
        },
      );
      // Simulate an earlier finalization that already claimed the spend set.
      await quota.increment({
        organizationId: input.organizationId,
        requestId: input.requestId,
      });

      await expect(finalizeToTimeout(service)).resolves.toBe('timeout');
      firstInsert.reject(new Error('late insert failure'));
      await flushBackground();

      expect(repository.attempts).toBe(2);
      expect(telemetry.failures).toEqual(['timeout']);
      expect(logger.reasons).toEqual(['timeout']);
      expect(quota.releases).toEqual([]);
    });

    it('keeps the row and quota unit when a second finalization landed the same request meanwhile', async () => {
      const firstInsert = createDeferred();
      const rows = new Map<string, UsageRecord>();
      const { repository, logger, telemetry, quota, service } = setup(
        async (record, attempt) => {
          if (attempt === 1) {
            await firstInsert.promise;
            return;
          }
          // ON CONFLICT (request_id) DO NOTHING as in PostgresUsageRepository.
          if (!rows.has(record.requestId)) {
            rows.set(record.requestId, record);
          }
        },
      );

      await expect(finalizeToTimeout(service)).resolves.toBe('timeout');

      await expect(
        service.finalize({ ...input, quotaTracked: true }),
      ).resolves.toBe('landed');
      expect(rows.size).toBe(1);
      expect(quota.requestIds).toEqual([input.requestId]);

      // First insert fails after the second finalization landed the row; the
      // repeat sees the existing row via ON CONFLICT DO NOTHING and succeeds.
      firstInsert.reject(new Error('late insert failure'));
      await flushBackground();

      expect(repository.attempts).toBe(3);
      expect(rows.size).toBe(1);
      expect(telemetry.failures).toEqual([]);
      expect(logger.records).toEqual([]);
      expect(quota.releases).toEqual([]);
    });

    it.each([
      ['async rejection', { releaseShouldFail: true }],
      ['synchronous throw', { releaseThrowsSync: true }],
    ] as const)(
      'causes no unhandled rejection when telemetry, logger, and quota release (%s) throw',
      async (_label, quotaFault) => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
          unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        try {
          const firstInsert = createDeferred();
          const { logger, telemetry, quota, service } = setup(
            async (_record, attempt) => {
              if (attempt === 1) {
                await firstInsert.promise;
                return;
              }
              throw new Error('repeat insert failure');
            },
          );
          logger.throwOnWriteFailed = true;
          telemetry.throwOnWriteFailed = true;
          Object.assign(quota, quotaFault);

          await expect(finalizeToTimeout(service)).resolves.toBe('timeout');
          firstInsert.reject(new Error('late insert failure'));
          await flushBackground();
          jest.useRealTimers();
          // Let Node emit any unhandledRejection on the next turn.
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });

          expect(unhandled).toEqual([]);
          expect(telemetry.failures).toEqual(['timeout']);
          expect(logger.reasons).toEqual(['timeout']);
          expect(quota.releases).toEqual([input.requestId]);
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
      },
    );
  });
});
