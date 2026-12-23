import {
  type UsageRetentionBatch,
  type UsageRetentionBatchRequest,
  type UsageRetentionCursor,
  type UsageRetentionPort,
  UsageRetentionService,
  calculateUsageRetentionCutoff,
} from './usage-retention';

class FakeUsageRetentionPort implements UsageRetentionPort {
  readonly requests: UsageRetentionBatchRequest[] = [];
  readonly undeliveredRequests: UsageRetentionBatchRequest[] = [];
  batches: UsageRetentionBatch[] = [];
  undeliveredBatches: UsageRetentionBatch[] = [];
  dispatchAttemptBatches: number[] = [];

  async pruneBatch(
    request: UsageRetentionBatchRequest,
  ): Promise<UsageRetentionBatch> {
    this.requests.push(request);
    return this.batches.shift() ?? { deleted: 0 };
  }

  async pruneUndeliveredBatch(
    request: UsageRetentionBatchRequest,
  ): Promise<UsageRetentionBatch> {
    this.undeliveredRequests.push(request);
    return this.undeliveredBatches.shift() ?? { deleted: 0 };
  }

  async pruneDispatchAttempts(): Promise<number> {
    return this.dispatchAttemptBatches.shift() ?? 0;
  }
}

/** A cursor instant as PostgreSQL returns it: UTC with microseconds. */
function cursorInstant(at: Date): string {
  return at.toISOString().replace('Z', '000Z');
}

class InMemoryUsageRetentionPort implements UsageRetentionPort {
  constructor(
    readonly rows: UsageRetentionCursor[],
    private readonly now: () => Date = () => new Date(),
  ) {}

  async pruneBatch(
    request: UsageRetentionBatchRequest,
  ): Promise<UsageRetentionBatch> {
    // Mirrors the database function: the cutoff is computed inside the prune.
    const cutoff = cursorInstant(calculateUsageRetentionCutoff(this.now()));
    const candidates = this.rows
      .filter((row) => row.createdAt < cutoff)
      .filter(
        (row) =>
          request.after === undefined ||
          row.createdAt > request.after.createdAt ||
          (row.createdAt === request.after.createdAt &&
            row.requestId > request.after.requestId),
      )
      .sort((left, right) =>
        `${left.createdAt}${left.requestId}` <
        `${right.createdAt}${right.requestId}`
          ? -1
          : 1,
      )
      .slice(0, request.batchSize);

    for (const candidate of candidates) {
      const index = this.rows.indexOf(candidate);
      if (index >= 0) {
        this.rows.splice(index, 1);
      }
    }

    const nextCursor = candidates.at(-1);
    return nextCursor === undefined
      ? { deleted: 0 }
      : { deleted: candidates.length, nextCursor };
  }

  async pruneDispatchAttempts(): Promise<number> {
    return 0;
  }

  async pruneUndeliveredBatch(): Promise<UsageRetentionBatch> {
    return { deleted: 0 };
  }
}

describe('UsageRetentionService', () => {
  it('captures a clamped UTC cutoff and completes after bounded batches', async () => {
    const port = new FakeUsageRetentionPort();
    port.batches = [
      {
        deleted: 2,
        nextCursor: {
          createdAt: '2025-02-28T02:29:59.000000Z',
          requestId: 'req_oldest',
        },
      },
      {
        deleted: 1,
        nextCursor: {
          createdAt: '2025-02-28T02:30:00.000000Z',
          requestId: 'req_newer',
        },
      },
      { deleted: 0 },
    ];
    const events: unknown[] = [];
    const service = new UsageRetentionService(
      port,
      () => new Date('2026-03-31T02:30:00.000Z'),
    );

    await expect(service.prune((event) => events.push(event))).resolves.toEqual(
      {
        cutoff: new Date('2025-02-28T02:30:00.000Z'),
        batches: 2,
        deleted: 3,
        dispatchAttemptsDeleted: 0,
        undeliveredResponsesDeleted: 0,
      },
    );
    expect(port.requests).toEqual([
      {
        batchSize: 1000,
      },
      {
        batchSize: 1000,
        after: {
          createdAt: '2025-02-28T02:29:59.000000Z',
          requestId: 'req_oldest',
        },
      },
      {
        batchSize: 1000,
        after: {
          createdAt: '2025-02-28T02:30:00.000000Z',
          requestId: 'req_newer',
        },
      },
    ]);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'started',
      batchSize: 1000,
      cutoff: new Date('2025-02-28T02:30:00.000Z'),
    });
    expect(events[1]).toMatchObject({
      type: 'completed',
      batches: 2,
      deleted: 3,
      status: 'completed',
    });
  });

  it('clamps calendar subtraction at the target month end', () => {
    expect(
      calculateUsageRetentionCutoff(new Date('2024-03-31T02:30:00.000Z')),
    ).toEqual(new Date('2023-02-28T02:30:00.000Z'));
    expect(
      calculateUsageRetentionCutoff(new Date('2024-02-29T02:30:00.000Z')),
    ).toEqual(new Date('2023-01-29T02:30:00.000Z'));
  });

  it('succeeds as a no-op when no rows are eligible', async () => {
    const port = new FakeUsageRetentionPort();
    const events: unknown[] = [];

    await expect(
      new UsageRetentionService(
        port,
        () => new Date('2026-09-19T02:30:00.000Z'),
      ).prune((event) => events.push(event)),
    ).resolves.toMatchObject({ batches: 0, deleted: 0 });
    expect(events.at(-1)).toMatchObject({
      type: 'completed',
      batches: 0,
      deleted: 0,
      status: 'completed',
    });
  });

  it('prunes expired dispatch attempts in bounded batches even without usage rows', async () => {
    const port = new FakeUsageRetentionPort();
    port.dispatchAttemptBatches = [1000, 2, 0];

    await expect(
      new UsageRetentionService(
        port,
        () => new Date('2026-09-19T02:30:00.000Z'),
      ).prune(),
    ).resolves.toMatchObject({
      batches: 0,
      deleted: 0,
      dispatchAttemptsDeleted: 1002,
    });
  });

  it('prunes dispatch attempts before the usage rows that resolve them', async () => {
    const port = new FakeUsageRetentionPort();
    port.dispatchAttemptBatches = [2, 0];
    port.batches = [
      {
        deleted: 3,
        dispatchAttemptsDeleted: 1,
        nextCursor: {
          createdAt: '2025-08-18T02:29:59.000000Z',
          requestId: 'req_oldest',
        },
      },
    ];
    const attempts = jest.spyOn(port, 'pruneDispatchAttempts');
    const usage = jest.spyOn(port, 'pruneBatch');

    await expect(
      new UsageRetentionService(
        port,
        () => new Date('2026-09-19T02:30:00.000Z'),
      ).prune(),
    ).resolves.toMatchObject({ deleted: 3, dispatchAttemptsDeleted: 3 });

    expect(Math.max(...attempts.mock.invocationCallOrder)).toBeLessThan(
      Math.min(...usage.mock.invocationCallOrder),
    );
  });

  it('leaves the usage rows alone when the dispatch-attempt phase fails', async () => {
    const port = new FakeUsageRetentionPort();
    port.pruneDispatchAttempts = async () => {
      throw new Error('database unavailable');
    };

    await expect(
      new UsageRetentionService(
        port,
        () => new Date('2026-09-19T02:30:00.000Z'),
      ).prune(),
    ).rejects.toMatchObject({ code: 'DATABASE_FAILURE' });
    expect(port.requests).toEqual([]);
  });

  it('prunes undelivered responses on the same run, in cursor batches', async () => {
    const port = new FakeUsageRetentionPort();
    port.undeliveredBatches = [
      {
        deleted: 2,
        nextCursor: {
          createdAt: '2025-02-28T02:29:59.000000Z',
          requestId: 'req_undelivered_oldest',
        },
      },
      { deleted: 0 },
    ];

    await expect(
      new UsageRetentionService(
        port,
        () => new Date('2026-03-31T02:30:00.000Z'),
      ).prune(),
    ).resolves.toMatchObject({ deleted: 0, undeliveredResponsesDeleted: 2 });
    expect(port.undeliveredRequests).toEqual([
      { batchSize: 1000 },
      {
        batchSize: 1000,
        after: {
          createdAt: '2025-02-28T02:29:59.000000Z',
          requestId: 'req_undelivered_oldest',
        },
      },
    ]);
  });

  it('retains cutoff and future rows and makes reruns idempotent', async () => {
    const cutoff = '2025-08-19T02:30:00.000000Z';
    const port = new InMemoryUsageRetentionPort(
      [
        {
          createdAt: '2025-08-19T02:29:59.999000Z',
          requestId: 'req_expired',
        },
        { createdAt: cutoff, requestId: 'req_exact' },
        {
          createdAt: '2026-09-19T02:30:00.000000Z',
          requestId: 'req_future',
        },
      ],
      () => new Date('2026-09-19T02:30:00.000Z'),
    );
    const service = new UsageRetentionService(
      port,
      () => new Date('2026-09-19T02:30:00.000Z'),
    );

    await expect(service.prune()).resolves.toMatchObject({
      batches: 1,
      deleted: 1,
    });
    await expect(service.prune()).resolves.toMatchObject({
      batches: 0,
      deleted: 0,
    });
    expect(port.rows).toEqual([
      { createdAt: cutoff, requestId: 'req_exact' },
      {
        createdAt: '2026-09-19T02:30:00.000000Z',
        requestId: 'req_future',
      },
    ]);
  });

  it('reports committed progress when a later batch fails', async () => {
    const port = new FakeUsageRetentionPort();
    port.batches = [
      {
        deleted: 1000,
        nextCursor: {
          createdAt: '2025-08-18T02:29:59.000000Z',
          requestId: 'req_1000',
        },
      },
    ];
    let calls = 0;
    const originalPruneBatch = port.pruneBatch.bind(port);
    port.pruneBatch = async (request) => {
      calls += 1;
      if (calls === 2) {
        throw new Error('database unavailable');
      }
      return originalPruneBatch(request);
    };
    const events: unknown[] = [];

    await expect(
      new UsageRetentionService(
        port,
        () => new Date('2026-09-19T02:30:00.000Z'),
      ).prune((event) => events.push(event)),
    ).rejects.toMatchObject({
      code: 'DATABASE_FAILURE',
    });
    expect(events.at(-1)).toMatchObject({
      type: 'failed',
      batches: 1,
      deleted: 1000,
      dispatchAttemptsDeleted: 0,
      status: 'failed',
      errorCode: 'DATABASE_FAILURE',
    });
  });

  it.each([
    {
      label: 'moves back in time',
      nextCursor: { createdAt: '2024-01-01T00:00:00.123099Z', requestId: 'b' },
    },
    {
      label: 'repeats the same row',
      nextCursor: { createdAt: '2024-01-01T00:00:00.123100Z', requestId: 'a' },
    },
    {
      label: 'is not a microsecond instant',
      nextCursor: { createdAt: '2024-01-01T00:00:00.124Z', requestId: 'b' },
    },
  ])(
    'stops when the cursor $label and still counts the committed batch',
    async ({ nextCursor }) => {
      const port = new FakeUsageRetentionPort();
      port.batches = [
        {
          deleted: 1000,
          nextCursor: {
            createdAt: '2024-01-01T00:00:00.123100Z',
            requestId: 'a',
          },
        },
        { deleted: 1, nextCursor },
      ];
      const events: unknown[] = [];

      await expect(
        new UsageRetentionService(port).prune((event) => events.push(event)),
      ).rejects.toMatchObject({ code: 'DATABASE_FAILURE' });
      expect(events.at(-1)).toMatchObject({
        type: 'failed',
        batches: 2,
        deleted: 1001,
      });
    },
  );
});
