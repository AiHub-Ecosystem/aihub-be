import { readFileSync } from 'node:fs';

import { isRecord } from '@/common/is-record';
import {
  type UsageRetentionBatch,
  type UsageRetentionPort,
  calculateUsageRetentionCutoff,
} from '@/modules/metering/usage-recording/application/retention/usage-retention';
import type { WritingChartRevocationAuditRepositoryPort } from '@/modules/writing/chart-uploads/application/lifecycle/writing-chart-revocation.port';
import { effectiveMaintenanceTime } from '../../../scripts/cli/operator-safety.cjs';
import {
  formatUsageRetentionEvent,
  parseUsagePruneArguments,
  runUsagePruneCommand,
} from './usage-prune';

function parseJsonLine(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  if (!isRecord(value)) {
    throw new Error('usage prune output is not a JSON object');
  }
  return value;
}

class FakeUsageRetentionPort implements UsageRetentionPort {
  readonly pruneCalls: string[] = [];
  readonly previewCounts = {
    usageRecords: 4,
    dispatchAttempts: 2,
    undeliveredResponses: 0,
  };
  constructor(
    private readonly batch: UsageRetentionBatch = { deleted: 0 },
    private readonly closeError?: Error,
  ) {}

  async pruneBatch(): Promise<UsageRetentionBatch> {
    this.pruneCalls.push('usage');
    return this.batch;
  }

  async pruneUndeliveredBatch(): Promise<UsageRetentionBatch> {
    this.pruneCalls.push('undelivered');
    return { deleted: 0 };
  }

  async pruneDispatchAttempts(): Promise<number> {
    this.pruneCalls.push('dispatch_attempts');
    return 0;
  }

  async previewPrune() {
    return this.previewCounts;
  }

  async close(): Promise<void> {
    if (this.closeError !== undefined) {
      throw this.closeError;
    }
  }
}

class ClockAwareUsageRetentionPort implements UsageRetentionPort {
  readonly rows = [
    {
      createdAt: new Date('2025-09-30T23:59:59.000Z'),
      requestId: 'req_expired',
    },
    {
      createdAt: new Date('2025-10-15T00:00:00.000Z'),
      requestId: 'req_retained',
    },
  ];

  constructor(private readonly databaseNow: Date) {}

  async pruneBatch() {
    // Mirrors the database function: cutoff computed inside from the DB clock.
    const cutoff = calculateUsageRetentionCutoff(this.databaseNow);
    const eligible = this.rows.filter((row) => row.createdAt < cutoff);
    for (const row of eligible) this.rows.splice(this.rows.indexOf(row), 1);
    const last = eligible.at(-1);
    return last === undefined
      ? { deleted: 0 }
      : {
          deleted: eligible.length,
          nextCursor: {
            createdAt: last.createdAt.toISOString().replace('Z', '000Z'),
            requestId: last.requestId,
          },
        };
  }

  async pruneDispatchAttempts() {
    return 0;
  }

  async pruneUndeliveredBatch() {
    return { deleted: 0 };
  }
}

function scheduledSummaryPattern(): RegExp {
  const wrapper = readFileSync(
    'scripts/ops/host-jobs/host-scheduled-job.sh',
    'utf8',
  );
  const pattern = /^readonly PRUNE_SUMMARY_PATTERN='(.+)'$/m.exec(wrapper)?.[1];
  if (pattern === undefined) throw new Error('no prune summary pattern');
  return new RegExp(pattern);
}

describe('formatUsageRetentionEvent', () => {
  it('formats completion as stable JSONL without sensitive fields', () => {
    expect(
      formatUsageRetentionEvent({
        type: 'completed',
        startedAt: new Date('2026-09-19T02:30:00.000Z'),
        completedAt: new Date('2026-09-19T02:30:04.000Z'),
        cutoff: new Date('2025-08-19T02:30:00.000Z'),
        batchSize: 1000,
        batches: 2,
        deleted: 1234,
        dispatchAttemptsDeleted: 567,
        undeliveredResponsesDeleted: 89,
        status: 'completed',
      }),
    ).toBe(
      JSON.stringify({
        event: 'usage_prune_completed',
        completed_at: '2026-09-19T02:30:04.000Z',
        cutoff: '2025-08-19T02:30:00.000Z',
        batch_size: 1000,
        batches: 2,
        deleted: 1234,
        dispatch_attempts_deleted: 567,
        undelivered_responses_deleted: 89,
        status: 'completed',
      }),
    );
  });

  it('formats a configuration failure with a safe code and null cutoff', () => {
    expect(
      formatUsageRetentionEvent({
        type: 'failed',
        startedAt: new Date('2026-09-19T02:30:00.000Z'),
        failedAt: new Date('2026-09-19T02:30:00.001Z'),
        cutoff: null,
        batchSize: 1000,
        batches: 0,
        deleted: 0,
        dispatchAttemptsDeleted: 0,
        undeliveredResponsesDeleted: 0,
        status: 'failed',
        errorCode: 'CONFIGURATION_MISSING',
      }),
    ).toBe(
      JSON.stringify({
        event: 'usage_prune_failed',
        failed_at: '2026-09-19T02:30:00.001Z',
        cutoff: null,
        batch_size: 1000,
        batches: 0,
        deleted: 0,
        dispatch_attempts_deleted: 0,
        undelivered_responses_deleted: 0,
        status: 'failed',
        error_code: 'CONFIGURATION_MISSING',
      }),
    );
  });
});

describe('parseUsagePruneArguments', () => {
  it('normalizes dry-run arguments without opening a database connection', () => {
    expect(
      parseUsagePruneArguments({
        databaseUrl: ' postgres://operator ',
        dryRun: true,
        cutoffSource: 'database',
      }),
    ).toEqual({
      databaseUrl: ' postgres://operator ',
      dryRun: true,
      cutoffSource: 'database',
    });
  });

  it('rejects a missing database URL before opening a connection', () => {
    expect(() => parseUsagePruneArguments({ databaseUrl: '  ' })).toThrow(
      'DATABASE_URL is required',
    );
  });
});

describe('runUsagePruneCommand', () => {
  it('does not delete evidence newer than the database-clock cutoff when process time is ahead', async () => {
    const processNow = new Date('2026-12-01T00:00:00.000Z');
    const databaseNow = new Date('2026-11-01T00:00:00.000Z');
    const maintenanceClock = effectiveMaintenanceTime(processNow, databaseNow);
    const repository = new ClockAwareUsageRetentionPort(databaseNow);
    const lines: string[] = [];

    await runUsagePruneCommand({
      databaseUrl: 'postgres://test',
      repository,
      clock: () => maintenanceClock.now,
      cutoffSource: maintenanceClock.source,
      emit: (line) => lines.push(line),
    });

    expect(repository.rows).toEqual([
      {
        createdAt: new Date('2025-10-15T00:00:00.000Z'),
        requestId: 'req_retained',
      },
    ]);
    expect(lines.map(parseJsonLine).at(-1)).toMatchObject({
      event: 'usage_prune_completed',
      cutoff: '2025-10-01T00:00:00.000Z',
      cutoff_source: 'database',
      deleted: 1,
    });
  });

  it('previews both age-based deletes without executing either delete', async () => {
    const lines: string[] = [];
    const repository = new FakeUsageRetentionPort();
    const pruneExpired = jest.fn();
    const auditRepository: WritingChartRevocationAuditRepositoryPort = {
      findActiveOperatorAccount: jest.fn(),
      requestRevocation: jest.fn(),
      append: jest.fn(),
      pruneExpired,
      countExpired: jest.fn().mockResolvedValue(3),
    };

    await runUsagePruneCommand({
      databaseUrl: 'postgres://test',
      repository,
      writingChartAuditRepository: auditRepository,
      dryRun: true,
      now: new Date('2026-10-19T02:30:00.000Z'),
      cutoffSource: 'database',
      emit: (line) => lines.push(line),
    });

    expect(repository.pruneCalls).toEqual([]);
    expect(pruneExpired).not.toHaveBeenCalled();
    expect(lines.map(parseJsonLine)).toEqual([
      {
        event: 'usage_prune_preview',
        cutoff: '2025-09-19T02:30:00.000Z',
        cutoff_source: 'database',
        would_delete: {
          usage_records: 4,
          dispatch_attempts: 2,
          undelivered_responses: 0,
        },
        status: 'preview',
      },
      {
        event: 'writing_chart_revocation_audit_prune_preview',
        cutoff: '2024-10-19T02:30:00.000Z',
        cutoff_source: 'database',
        would_delete: 3,
        status: 'preview',
      },
    ]);
  });

  it('emits a completion event with a fresh end timestamp', async () => {
    const lines: string[] = [];
    const start = new Date('2026-09-19T02:30:00.000Z');
    const end = new Date('2026-09-19T02:30:04.000Z');
    const clock = jest
      .fn<Date, []>()
      .mockReturnValueOnce(start)
      .mockReturnValueOnce(end);

    await expect(
      runUsagePruneCommand({
        databaseUrl: 'postgres://test',
        repository: new FakeUsageRetentionPort(),
        clock,
        emit: (line) => lines.push(line),
      }),
    ).resolves.toMatchObject({ batches: 0, deleted: 0 });

    expect(lines.map(parseJsonLine)).toEqual([
      {
        event: 'usage_prune_started',
        started_at: start.toISOString(),
        cutoff: '2025-08-19T02:30:00.000Z',
        batch_size: 1000,
      },
      {
        event: 'usage_prune_completed',
        completed_at: end.toISOString(),
        cutoff: '2025-08-19T02:30:00.000Z',
        batch_size: 1000,
        batches: 0,
        deleted: 0,
        dispatch_attempts_deleted: 0,
        undelivered_responses_deleted: 0,
        status: 'completed',
      },
    ]);
  });

  it('reports a safe failure when closing the database fails', async () => {
    const lines: string[] = [];
    const start = new Date('2026-09-19T02:30:00.000Z');
    const failure = new Date('2026-09-19T02:30:04.000Z');
    const clock = jest
      .fn<Date, []>()
      .mockReturnValueOnce(start)
      .mockReturnValueOnce(new Date('2026-09-19T02:30:04.000Z'))
      .mockReturnValueOnce(failure);

    await expect(
      runUsagePruneCommand({
        databaseUrl: 'postgres://test',
        repository: new FakeUsageRetentionPort(
          { deleted: 0 },
          new Error('raw pool shutdown detail'),
        ),
        clock,
        emit: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ code: 'DATABASE_FAILURE' });

    expect(lines.map(parseJsonLine)).toEqual([
      {
        event: 'usage_prune_started',
        started_at: start.toISOString(),
        cutoff: '2025-08-19T02:30:00.000Z',
        batch_size: 1000,
      },
      {
        event: 'usage_prune_failed',
        failed_at: failure.toISOString(),
        cutoff: '2025-08-19T02:30:00.000Z',
        batch_size: 1000,
        batches: 0,
        deleted: 0,
        dispatch_attempts_deleted: 0,
        undelivered_responses_deleted: 0,
        status: 'failed',
        error_code: 'DATABASE_FAILURE',
      },
    ]);
    expect(lines.join('\n')).not.toContain('raw pool shutdown detail');
  });

  it('reports missing configuration before opening Postgres', async () => {
    const lines: string[] = [];

    await expect(
      runUsagePruneCommand({
        databaseUrl: ' ',
        now: new Date('2026-09-19T02:30:00.000Z'),
        emit: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ code: 'CONFIGURATION_MISSING' });

    expect(lines).toEqual([
      JSON.stringify({
        event: 'usage_prune_failed',
        failed_at: '2026-09-19T02:30:00.000Z',
        cutoff: null,
        batch_size: 1000,
        batches: 0,
        deleted: 0,
        dispatch_attempts_deleted: 0,
        undelivered_responses_deleted: 0,
        status: 'failed',
        error_code: 'CONFIGURATION_MISSING',
      }),
    ]);
  });

  it('runs the Writing chart audit retention step inside usage:prune', async () => {
    const lines: string[] = [];
    const auditRepository = {
      findActiveOperatorAccount: jest.fn(),
      requestRevocation: jest.fn(),
      append: jest.fn(),
      pruneExpired: jest
        .fn<Promise<number>, [Date, number]>()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(0),
      countExpired: jest.fn().mockResolvedValue(0),
      close: jest.fn().mockResolvedValue(undefined),
    };

    await runUsagePruneCommand({
      databaseUrl: 'postgres://test',
      repository: new FakeUsageRetentionPort(),
      writingChartAuditRepository: auditRepository,
      now: new Date('2026-10-19T02:30:00.000Z'),
      emit: (line) => lines.push(line),
    });

    expect(auditRepository.pruneExpired).toHaveBeenNthCalledWith(
      1,
      new Date('2024-10-19T02:30:00.000Z'),
      1_000,
    );
    expect(auditRepository.pruneExpired).toHaveBeenNthCalledWith(
      2,
      new Date('2024-10-19T02:30:00.000Z'),
      1_000,
    );
    expect(
      lines
        .map(parseJsonLine)
        .find(
          (event) =>
            event['event'] === 'writing_chart_revocation_audit_prune_completed',
        ),
    ).toMatchObject({ deleted: 1, status: 'completed' });
    expect(auditRepository.close).toHaveBeenCalledTimes(1);
  });

  it('reports the finished usage prune when the Writing chart audit prune fails', async () => {
    const lines: string[] = [];

    await expect(
      runUsagePruneCommand({
        databaseUrl: 'postgres://test',
        repository: new ClockAwareUsageRetentionPort(
          new Date('2026-11-01T00:00:00.000Z'),
        ),
        writingChartAuditRepository: {
          findActiveOperatorAccount: jest.fn(),
          requestRevocation: jest.fn(),
          append: jest.fn(),
          pruneExpired: jest
            .fn()
            .mockRejectedValue(new Error('raw audit driver detail')),
          countExpired: jest.fn(),
        },
        now: new Date('2026-11-01T00:00:00.000Z'),
        cutoffSource: 'database',
        emit: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ code: 'DATABASE_FAILURE' });

    const events = lines.map(parseJsonLine);
    expect(events.map((event) => event['event'])).toEqual([
      'usage_prune_started',
      'usage_prune_completed',
      'writing_chart_revocation_audit_prune_failed',
    ]);
    expect(events[1]).toMatchObject({ deleted: 1, status: 'completed' });
    expect(lines.join('\n')).not.toContain('raw audit driver detail');
    // The scheduled wrapper logs only the lines its pattern accepts, so a
    // field added to an event here has to be added there too.
    for (const line of lines.slice(1)) {
      expect(line).toMatch(scheduledSummaryPattern());
    }
  });
});
