import type { PostgresRawParameter } from '@/modules/persistence/persistence.module';
import {
  prismaFromQueryFake,
  rawParamValue,
} from '@/modules/persistence/testing/query-fake-client';
import { recordSecurityJournalEntry } from './security-journal';

describe('recordSecurityJournalEntry', () => {
  it('inserts with bound values and leaves recorded_at to the database clock', async () => {
    const statements: {
      sql: string;
      values: readonly PostgresRawParameter[];
    }[] = [];
    const transaction = prismaFromQueryFake({
      query: async (sql, values) => {
        statements.push({ sql, values });
        return [];
      },
      execute: async (sql, values) => {
        statements.push({ sql, values });
        return 1;
      },
    });

    await recordSecurityJournalEntry(transaction, {
      act: 'api_key.revoked',
      organizationId: 'org_1',
      state: { apiKeyId: 'ak_1' },
    });

    expect(statements).toHaveLength(1);
    const statement = statements[0];
    expect(statement?.sql).toContain('INSERT INTO security_journal');
    expect(statement?.sql).not.toContain('recorded_at');
    expect(statement?.sql).not.toContain('org_1');
    expect(statement?.values[0]).toMatch(/^sj_/);
    expect(statement?.values.slice(1, 4).map(rawParamValue)).toEqual([
      'api_key.revoked',
      'org_1',
      null,
    ]);
    expect(rawParamValue(statement?.values[4] ?? null)).toBe(
      JSON.stringify({ apiKeyId: 'ak_1' }),
    );
  });

  it('propagates a failed insert so the caller transaction fails', async () => {
    const transaction = prismaFromQueryFake({
      query: async () => [],
      execute: async () => {
        throw new Error('journal unavailable');
      },
    });
    await expect(
      recordSecurityJournalEntry(transaction, {
        act: 'user.disabled',
        userAccountId: 'usr_1',
        state: {},
      }),
    ).rejects.toThrow('journal unavailable');
  });
});
