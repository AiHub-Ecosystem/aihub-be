import { readEmailRefundUnresolvedAge } from './postgres-email-refund-outcomes';

describe('readEmailRefundUnresolvedAge', () => {
  it('groups unresolved durable refund evidence by bounded kind', async () => {
    const query = jest.fn().mockResolvedValue([
      { kind: 'verification_email', oldest_age_seconds: 600 },
      { kind: 'unknown', oldest_age_seconds: 720 },
    ]);
    const client = { $queryRawUnsafe: query } as never;
    const now = new Date('2026-12-08T12:00:00.000Z');
    const kinds = ['verification_email'] as const;

    await expect(
      readEmailRefundUnresolvedAge(client, { now, kinds }),
    ).resolves.toEqual([
      { kind: 'verification_email', oldestAgeSeconds: 600 },
      { kind: 'unknown', oldestAgeSeconds: 720 },
    ]);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('refund_intent IS NOT NULL'),
      now,
      kinds,
    );
    const calls = query.mock.calls as unknown as readonly [
      string,
      ...unknown[],
    ][];
    expect(calls[0]?.[0]).toContain('refund_committed_at IS NULL');
  });
});
