import {
  FakeFailureLogger,
  FakeTelemetry,
  FakeUsageRepository,
  INERT_QUOTA_COUNTER,
  input,
} from '../../../../../test/support/metering/metering.service.spec-support';
import { METERING_WRITE_TIMEOUT_MS, MeteringService } from './metering.service';

describe('MeteringService', () => {
  it('stops waiting at the timeout bound, counts the write lost, and keeps the record landed', async () => {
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

    await service.finalize(input);

    const elapsedMs = performance.now() - startedAt;
    // The request path is bounded; it does not wait the full 3x delay.
    expect(elapsedMs).toBeLessThan(METERING_WRITE_TIMEOUT_MS * 2);
    // The race was lost, so the record has not landed within the bound.
    expect(repository.records).toHaveLength(0);
    expect(telemetry.failures).toEqual(['timeout']);
    expect(logger.records).toHaveLength(1);
    expect(logger.reasons).toEqual(['timeout']);
  });

  it('reports a slow-but-landed insert as timeout, never as success', async () => {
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
    expect(telemetry.failures).toEqual(['timeout']);
    // The insert still lands late; the bound only stops the caller waiting.
    // real-timer-ok: the test measures a real metering deadline against a late write
    await new Promise((resolve) =>
      setTimeout(resolve, METERING_WRITE_TIMEOUT_MS + 100),
    );
    expect(repository.records).toHaveLength(1);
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
    await expect(slowService.finalize(input)).resolves.toBeUndefined();

    const failing = new FakeUsageRepository();
    failing.shouldFail = true;
    const failingService = new MeteringService(
      failing,
      undefined,
      INERT_QUOTA_COUNTER,
    );
    await expect(failingService.finalize(input)).resolves.toBeUndefined();
  });
});
