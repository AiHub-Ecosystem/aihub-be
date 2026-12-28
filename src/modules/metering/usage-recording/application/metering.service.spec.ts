import {
  FakeFailureLogger,
  FakeQuotaCounter,
  FakeTelemetry,
  FakeUndeliveredResponseRepository,
  FakeUsageRepository,
  INERT_QUOTA_COUNTER,
  input,
} from '../../../../../test/support/metering/metering.service.spec-support';
import {
  DOWNSTREAM_USAGE_REPORTING,
  MeteringService,
  resolveMeteringStatus,
} from './metering.service';

describe('MeteringService', () => {
  it('does not meter a retrieval operation', () => {
    expect(
      resolveMeteringStatus({
        mode: 'none',
        usageReportingExpected: true,
        modelCalled: true,
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      }),
    ).toBe('not_applicable');
  });

  it('records an unstored result as model-called, unbilled, with its usage (#498)', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    await service.finalize({
      ...input,
      outcome: 'internal_error',
      httpStatus: 503,
      errorCode: 'DATABASE_UNAVAILABLE',
      modelCalled: true,
    });

    expect(repository.records).toEqual([
      expect.objectContaining({
        outcome: 'internal_error',
        billableRequests: 0,
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        meteringStatus: 'complete',
      }),
    ]);
  });

  it('does not bill or count quota for an injected non-metered operation', async () => {
    const repository = new FakeUsageRepository();
    const quota = new FakeQuotaCounter();
    const service = new MeteringService(
      repository,
      new FakeFailureLogger(),
      quota,
      {
        'speaking.grading': { meteringMode: 'none', downstream: 'ai-speaking' },
      },
    );

    await service.finalize({ ...input, operation: 'speaking.grading' });

    expect(repository.records[0]?.billableRequests).toBe(0);
    expect(quota.increments).toEqual([]);
  });

  it('declares the current usage policy for every catalogued downstream', () => {
    expect(DOWNSTREAM_USAGE_REPORTING).toEqual({
      'ai-writing': false,
      'ai-speaking': true,
    });
  });

  it('writes a complete billable record without changing provider totals', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    await service.finalize(input);

    expect(repository.records).toEqual([
      expect.objectContaining({
        requestId: input.requestId,
        service: 'writing',
        operation: input.operation,
        billableRequests: 1,
        meteringStatus: 'complete',
        usage: input.usage,
        models: input.models,
      }),
    ]);
  });

  it('bills a background completion once and counts it against quota once', async () => {
    const repository = new FakeUsageRepository();
    const quota = new FakeQuotaCounter();
    const service = new MeteringService(
      repository,
      new FakeFailureLogger(),
      quota,
    );

    await service.finalize({
      ...input,
      requestId: 'req_late:background',
      billingBasis: 'background_completion',
      quotaTracked: true,
    });

    expect({
      records: repository.records.map(({ billingBasis, billableRequests }) => ({
        billingBasis,
        billableRequests,
      })),
      increments: quota.increments,
    }).toEqual({
      records: [{ billingBasis: 'background_completion', billableRequests: 1 }],
      increments: ['org_acme'],
    });
  });

  it('records an ordinary request as billing its response', async () => {
    const repository = new FakeUsageRepository();

    await new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    ).finalize(input);

    expect(repository.records[0]?.billingBasis).toBe('response');
  });

  it('keeps incomplete usage unremarkable for non-reporting AI Writing', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    for (const operation of [
      'writing.task1.grade',
      'writing.task2.grade',
    ] as const) {
      await service.finalize({
        ...input,
        operation,
        usage: { inputTokens: 12 },
      });
    }

    expect(repository.records.map((record) => record.meteringStatus)).toEqual([
      'not_applicable',
      'not_applicable',
    ]);
  });

  it('flags incomplete usage for reporting AI Speaking operations', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    for (const operation of [
      'speaking.grading',
      'speaking.grading-json',
    ] as const) {
      await service.finalize({
        ...input,
        operation,
        usage: { inputTokens: 12 },
      });
    }

    expect(repository.records.map((record) => record.meteringStatus)).toEqual([
      'missing_usage',
      'missing_usage',
    ]);
    expect(repository.records.map((record) => record.usage)).toEqual([
      { inputTokens: 12 },
      { inputTokens: 12 },
    ]);
  });

  // A token count above the largest exactly representable integer is not a
  // count. `Number.isInteger` calls it one, and a usage record that reads as
  // complete while its own numbers cannot be summed exactly is worse than one
  // that admits something is missing.
  it('refuses a token count that cannot be represented exactly', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    await service.finalize({
      ...input,
      operation: 'speaking.grading',
      usage: {
        inputTokens: Number.MAX_SAFE_INTEGER + 1,
        outputTokens: 8,
        totalTokens: 20,
      },
    });

    expect(repository.records[0]).toEqual(
      expect.objectContaining({ meteringStatus: 'missing_usage' }),
    );
  });

  it('preserves valid partial usage without marking a non-reporting service anomalous', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    await service.finalize({
      ...input,
      usage: { inputTokens: 12 },
    });
    await service.finalize({
      ...input,
      usage: { inputTokens: -1, outputTokens: 8, totalTokens: 20 },
    });

    expect(repository.records[0]).toEqual(
      expect.objectContaining({
        meteringStatus: 'not_applicable',
        usage: { inputTokens: 12 },
      }),
    );
    expect(repository.records[0]?.usage).not.toHaveProperty('outputTokens');
    expect(repository.records[0]?.usage).not.toHaveProperty('totalTokens');
    expect(repository.records[1]).toEqual(
      expect.objectContaining({
        meteringStatus: 'not_applicable',
        usage: { outputTokens: 8, totalTokens: 20 },
      }),
    );
    expect(repository.records[1]?.usage).not.toHaveProperty('inputTokens');
  });

  it('does not bill an idempotency replay even though it completed successfully', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    await service.finalize({ ...input, idempotentReplay: true });

    expect(repository.records[0]?.billableRequests).toBe(0);
    expect(repository.records[0]?.outcome).toBe('success');
  });

  it('increments the quota counter for a tracked billable record', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);

    await service.finalize({ ...input, quotaTracked: true });

    expect(counter.increments).toEqual(['org_acme']);
    expect(repository.records).toHaveLength(1);
  });

  it('counts a repeated finalization of one request only once (#918)', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);

    await service.finalize({ ...input, quotaTracked: true });
    await service.finalize({ ...input, quotaTracked: true });

    expect(counter.requestIds).toEqual([input.requestId]);
    expect(counter.releases).toEqual([]);
    expect(repository.records).toHaveLength(2);
  });

  it('releases the counted unit when the durable usage write fails', async () => {
    const repository = new FakeUsageRepository();
    repository.shouldFail = true;
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);

    await service.finalize({ ...input, quotaTracked: true });

    expect(counter.releases).toEqual([input.requestId]);
  });

  it.each([
    ['fails', { shouldFail: true }, ['error']],
    ['times out', { delayMs: 150 }, []],
  ] as const)(
    'announces no status when the usage write %s (#646)',
    async (_name, fault, expectedFailures) => {
      const repository = Object.assign(new FakeUsageRepository(), fault);
      const logger = new FakeFailureLogger();
      const telemetry = new FakeTelemetry();
      const service = new MeteringService(
        repository,
        logger,
        INERT_QUOTA_COUNTER,
        undefined,
        telemetry,
      );
      const statuses: string[] = [];
      const resolved: string[] = [];

      await service.finalize({
        ...input,
        onRecordResolved: (status) => resolved.push(status),
        onStatusWritten: (status) => statuses.push(status),
      });

      expect(statuses).toEqual([]);
      // Quota is settled whether or not the row lands (ADR-0159).
      expect(resolved).toEqual(['complete']);
      expect(telemetry.failures).toEqual(expectedFailures);
      expect(logger.reasons).toEqual(expectedFailures);
    },
  );

  it('keeps the counted unit when the usage write only times out', async () => {
    const repository = new FakeUsageRepository();
    repository.delayMs = 150;
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);

    await service.finalize({ ...input, quotaTracked: true });

    expect(counter.releases).toEqual([]);
  });

  it('uses asynchronous event time for usage record and quota month', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);
    const occurredAt = new Date('2026-10-31T23:59:59.000Z');

    await service.finalize({ ...input, quotaTracked: true, occurredAt });

    expect(repository.records[0]?.occurredAt).toBe(occurredAt);
    expect(counter.occurredAt).toEqual([occurredAt]);
  });

  it('does not increment the quota counter for a replay', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);

    await service.finalize({
      ...input,
      quotaTracked: true,
      idempotentReplay: true,
    });

    expect(counter.increments).toHaveLength(0);
    expect(repository.records[0]?.billableRequests).toBe(0);
  });

  it('keeps the successful response path when the quota increment fails', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    counter.shouldFail = true;
    const service = new MeteringService(repository, undefined, counter);

    await expect(
      service.finalize({ ...input, quotaTracked: true }),
    ).resolves.toBe('landed');

    expect(repository.records[0]).toEqual(
      expect.objectContaining({
        billableRequests: 1,
        meteringStatus: 'quota_unverified',
      }),
    );
  });

  it('preserves quota-unverified evidence for an allowed non-billable outcome', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);

    await service.finalize({
      ...input,
      outcome: 'client_error',
      httpStatus: 400,
      modelCalled: false,
      quotaTracked: true,
      quotaUnverified: true,
    });

    expect(counter.increments).toHaveLength(0);
    expect(repository.records[0]).toEqual(
      expect.objectContaining({
        billableRequests: 0,
        meteringStatus: 'quota_unverified',
      }),
    );
  });

  it('reports the status only after the quota mutation that can change it', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    counter.shouldFail = true;
    const service = new MeteringService(repository, undefined, counter);
    const statuses: string[] = [];

    await service.finalize({
      ...input,
      outcome: 'success',
      httpStatus: 200,
      quotaTracked: true,
      onStatusWritten: (status) => statuses.push(status),
    });

    // Reported once, and as the status actually persisted. A reader that
    // learned the status before the quota counter rejected would report
    // `missing_usage` for a record stored as `quota_unverified`.
    expect(statuses).toEqual(['quota_unverified']);
    expect(repository.records[0]?.meteringStatus).toBe('quota_unverified');
  });

  it('reports the resolved status when the quota counter accepts', async () => {
    const repository = new FakeUsageRepository();
    const counter = new FakeQuotaCounter();
    const service = new MeteringService(repository, undefined, counter);
    const statuses: string[] = [];

    await service.finalize({
      ...input,
      outcome: 'success',
      httpStatus: 200,
      quotaTracked: true,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      onStatusWritten: (status) => statuses.push(status),
    });

    expect(statuses).toEqual(['complete']);
  });

  it('marks an authenticated failure before dispatch as not applicable', async () => {
    const repository = new FakeUsageRepository();
    const service = new MeteringService(
      repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );

    await service.finalize({
      ...input,
      outcome: 'client_error',
      httpStatus: 400,
      modelCalled: false,
    });

    expect(repository.records[0]?.meteringStatus).toBe('not_applicable');
  });

  describe('undelivered responses (ADR-0258, #406)', () => {
    function undeliveredService() {
      const repository = new FakeUsageRepository();
      const undelivered = new FakeUndeliveredResponseRepository();
      const telemetry = new FakeTelemetry();
      const service = new MeteringService(
        repository,
        undefined,
        INERT_QUOTA_COUNTER,
        undefined,
        telemetry,
        undelivered,
      );
      return { repository, undelivered, telemetry, service };
    }

    it('records beside a billed record whose connection closed first', async () => {
      const { repository, undelivered, telemetry, service } =
        undeliveredService();
      const billed: boolean[] = [];

      await service.finalize({
        ...input,
        connectionAbortedBeforeResponse: true,
        onBillableWritten: (value) => billed.push(value),
      });

      expect(repository.records[0]?.billableRequests).toBe(1);
      expect(undelivered.records).toEqual([
        {
          requestId: input.requestId,
          organizationId: input.organizationId,
          operation: input.operation,
        },
      ]);
      expect(telemetry.billedUndelivered).toEqual([input.operation]);
      expect(telemetry.undeliveredWriteFailures).toEqual([]);
      expect(billed).toEqual([true]);
    });

    it('writes no undelivered row on the happy path', async () => {
      const { undelivered, telemetry, service } = undeliveredService();

      await service.finalize(input);

      expect(undelivered.records).toEqual([]);
      expect(telemetry.billedUndelivered).toEqual([]);
    });

    it('writes no undelivered row when the aborted request never billed', async () => {
      const { repository, undelivered, service } = undeliveredService();
      const billed: boolean[] = [];

      await service.finalize({
        ...input,
        outcome: 'downstream_error',
        httpStatus: 502,
        connectionAbortedBeforeResponse: true,
        onBillableWritten: (value) => billed.push(value),
      });

      expect(repository.records[0]?.billableRequests).toBe(0);
      expect(undelivered.records).toEqual([]);
      expect(billed).toEqual([false]);
    });

    it('counts a failed undelivered insert and treats the request as delivered', async () => {
      const { undelivered, telemetry, service } = undeliveredService();
      undelivered.shouldFail = true;

      await service.finalize({
        ...input,
        connectionAbortedBeforeResponse: true,
      });

      expect(undelivered.records).toEqual([]);
      expect(telemetry.billedUndelivered).toEqual([]);
      expect(telemetry.undeliveredWriteFailures).toEqual([input.operation]);
    });

    it('writes no undelivered row for a background completion (its 504 was delivered)', async () => {
      const { repository, undelivered, service } = undeliveredService();

      await service.finalize({
        ...input,
        requestId: 'req_late:background',
        billingBasis: 'background_completion',
        connectionAbortedBeforeResponse: true,
      });

      expect(repository.records[0]?.billableRequests).toBe(1);
      expect(undelivered.records).toEqual([]);
    });

    it('records an undelivered response detected after billing', async () => {
      const { undelivered, telemetry, service } = undeliveredService();

      await service.recordUndeliveredResponse({
        requestId: input.requestId,
        organizationId: input.organizationId,
        operation: input.operation,
      });

      expect(undelivered.records).toHaveLength(1);
      expect(telemetry.billedUndelivered).toEqual([input.operation]);
    });
  });
});
