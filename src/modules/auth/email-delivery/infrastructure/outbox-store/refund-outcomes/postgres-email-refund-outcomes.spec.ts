import type { PostgresRawParameter } from '@/modules/persistence/persistence.module';
import { prismaFromQueryFake } from '@/modules/persistence/testing/query-fake-client';

import { readEmailRefundUnresolvedAge } from './postgres-email-refund-outcomes';

describe('readEmailRefundUnresolvedAge', () => {
  it('groups unresolved durable refund evidence by bounded kind', async () => {
    const calls: Array<{
      readonly sql: string;
      readonly values: readonly PostgresRawParameter[];
    }> = [];
    const client = prismaFromQueryFake({
      query: async (sql, values) => {
        calls.push({ sql, values });
        return [
          { kind: 'verification_email', oldest_age_seconds: 600 },
          { kind: 'unknown', oldest_age_seconds: 720 },
        ];
      },
    });
    const now = new Date('2026-12-08T12:00:00.000Z');
    const kinds = ['verification_email'] as const;

    await expect(
      readEmailRefundUnresolvedAge(client, { now, kinds }),
    ).resolves.toEqual([
      { kind: 'verification_email', oldestAgeSeconds: 600 },
      { kind: 'unknown', oldestAgeSeconds: 720 },
    ]);
    expect(calls[0]?.sql).toContain('refund_intent IS NOT NULL');
    expect(calls[0]?.sql).toContain('refund_committed_at IS NULL');
    expect(calls[0]?.values).toEqual(['{"verification_email"}', now]);
  });
});
