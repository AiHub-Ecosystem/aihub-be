import { runIdempotencyCleanupCommand } from './idempotency-cleanup';

describe('idempotency cleanup command', () => {
  it('loops through full batches and emits only the aggregate count', async () => {
    const cleanup = jest
      .fn<Promise<number>, [Date, number]>()
      .mockResolvedValueOnce(500)
      .mockResolvedValueOnce(500)
      .mockResolvedValueOnce(12);
    const emitted: string[] = [];
    const cutoff = new Date('2026-12-21T00:00:00.000Z');

    await expect(
      runIdempotencyCleanupCommand({
        databaseUrl: 'postgres://configured',
        now: cutoff,
        cleanup,
        emit: (line) => emitted.push(line),
      }),
    ).resolves.toBe(1_012);

    expect(cleanup.mock.calls).toEqual([
      [cutoff, 500],
      [cutoff, 500],
      [cutoff, 500],
    ]);
    expect(JSON.parse(emitted[0] ?? '{}')).toEqual({
      event: 'idempotency_cleanup_completed',
      cutoff: cutoff.toISOString(),
      cutoff_source: 'process',
      deleted: 1_012,
      writing_embed_sessions_deleted: 0,
      writing_embed_grade_reservations_deleted: 0,
    });
  });
});
