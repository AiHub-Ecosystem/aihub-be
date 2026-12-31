import type { PostgresRawParameter } from '@/modules/persistence/persistence.module';
import {
  type QueryHandle,
  prismaFromQueryFake,
} from '@/modules/persistence/testing/query-fake-client';

import { redactAccountAudit } from './postgres-account-audit-redaction';

describe('redactAccountAudit', () => {
  it('delegates locks and updates to the SECURITY DEFINER function and returns its count', async () => {
    const calls: Array<{
      readonly sql: string;
      readonly values: readonly PostgresRawParameter[];
    }> = [];
    const handle: QueryHandle = {
      query: async (sql, values) => {
        calls.push({ sql, values });
        return [{ redacted_count: 3 }];
      },
    };
    const client = prismaFromQueryFake({
      ...handle,
      transaction: async (callback) => callback(handle),
    });

    await expect(
      client.transaction((transaction) =>
        redactAccountAudit(
          transaction,
          ['closed@example.com'],
          'usr_01J00000000000000000000000',
        ),
      ),
    ).resolves.toBe(3);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain('redact_account_audit_events');
    expect(calls[0]?.sql).not.toContain('UPDATE organization_audit_events');
    expect(calls[0]?.values).toEqual([
      '{"closed@example.com"}',
      'usr_01J00000000000000000000000',
    ]);
  });

  it('passes an empty email list through for the function to handle', async () => {
    const queries: string[] = [];
    const handle: QueryHandle = {
      query: async (sql) => {
        queries.push(sql);
        return [{ redacted_count: 0 }];
      },
    };
    const client = prismaFromQueryFake({
      ...handle,
      transaction: async (callback) => callback(handle),
    });

    await expect(
      client.transaction((transaction) =>
        redactAccountAudit(transaction, [], 'usr_01J00000000000000000000000'),
      ),
    ).resolves.toBe(0);
    expect(queries).toHaveLength(1);
  });
});
