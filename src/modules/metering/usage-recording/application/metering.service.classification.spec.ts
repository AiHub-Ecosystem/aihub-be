import type { MeteringMode } from '@/catalog/operations/operation-catalog';
import type { MeteringStatus } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import {
  FakeFailureLogger,
  FakeUsageRepository,
  INERT_QUOTA_COUNTER,
  input,
} from '../../../../../test/support/metering/metering.service.spec-support';
import { MeteringService, resolveMeteringStatus } from './metering.service';

describe('MeteringService', () => {
  it('keeps a metering write failure off the customer path and logs the full safe record', async () => {
    const repository = new FakeUsageRepository();
    repository.shouldFail = true;
    const logger = new FakeFailureLogger();
    const service = new MeteringService(
      repository,
      logger,
      INERT_QUOTA_COUNTER,
    );

    await expect(service.finalize(input)).resolves.toBeUndefined();
    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toEqual(
      expect.objectContaining({ requestId: input.requestId }),
    );
  });

  const meteringCases: readonly [MeteringMode, boolean, MeteringStatus][] = [
    ['none', false, 'not_applicable'],
    ['model', true, 'missing_usage'],
  ];

  it.each(meteringCases)(
    'classifies %s operations without fabricating usage',
    (mode, usageReportingExpected, expected) => {
      expect(
        resolveMeteringStatus({
          mode,
          usageReportingExpected,
          ...(mode === 'model' ? { modelCalled: true } : {}),
        }),
      ).toBe(expected);
    },
  );

  it('keeps explicit no-model operations not applicable without zero tokens', () => {
    expect(
      resolveMeteringStatus({
        mode: 'model',
        modelCalled: false,
        usageReportingExpected: false,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      }),
    ).toBe('not_applicable');
  });

  it('marks quota as unverified before any usage classification', () => {
    expect(
      resolveMeteringStatus({
        mode: 'model',
        usageReportingExpected: true,
        quotaUnverified: true,
      }),
    ).toBe('quota_unverified');
  });

  it('does not flag missing usage for a service not expected to report it', () => {
    expect(
      resolveMeteringStatus({
        mode: 'model',
        modelCalled: true,
        usageReportingExpected: false,
      }),
    ).toBe('not_applicable');
  });

  it('keeps complete usage complete when reporting is enabled', () => {
    expect(
      resolveMeteringStatus({
        mode: 'model',
        modelCalled: true,
        usageReportingExpected: true,
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      }),
    ).toBe('complete');
  });

  it('flags incomplete usage when a service is expected to report it', () => {
    expect(
      resolveMeteringStatus({
        mode: 'model',
        modelCalled: true,
        usageReportingExpected: true,
        usage: { inputTokens: 12 },
      }),
    ).toBe('missing_usage');
  });

  it('flags invalid usage when reporting is enabled', () => {
    expect(
      resolveMeteringStatus({
        mode: 'model',
        modelCalled: true,
        usageReportingExpected: true,
        usage: { inputTokens: -1, outputTokens: 8, totalTokens: 20 },
      }),
    ).toBe('missing_usage');
  });

  it('does not let AI processing time decide token completeness', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    await service.finalize({
      ...input,
      usage: { inputTokens: 12 },
      aiProcessingMs: 70,
    });
    await service.finalize({
      ...input,
      usage: { inputTokens: 12 },
      aiProcessingMs: -1,
    });

    expect(repository.records).toEqual([
      expect.objectContaining({
        meteringStatus: 'not_applicable',
        aiProcessingMs: 70,
      }),
      expect.objectContaining({ meteringStatus: 'not_applicable' }),
    ]);
    expect(repository.records[1]).not.toHaveProperty('aiProcessingMs');
  });
});
