import type { Prisma } from '@prisma-client/client';

import { redactAccountAudit } from './postgres-account-audit-redaction';

describe('redactAccountAudit', () => {
  it('delegates locks and updates to the SECURITY DEFINER function and returns its count', async () => {
    const calls: Array<{
      readonly sql: string;
      readonly values: readonly unknown[];
    }> = [];
    const queryRaw = jest.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql: strings.join('?'), values });
        return [{ redacted_count: 3 }];
      },
    );
    const transaction = {
      $queryRaw: queryRaw,
    } as unknown as Prisma.TransactionClient;

    await expect(
      redactAccountAudit(
        transaction,
        ['closed@example.com'],
        'usr_01J00000000000000000000000',
      ),
    ).resolves.toBe(3);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(calls[0]?.sql).toContain('redact_account_audit_events');
    expect(calls[0]?.sql).not.toContain('UPDATE organization_audit_events');
    expect(calls[0]?.values).toEqual([
      ['closed@example.com'],
      'usr_01J00000000000000000000000',
    ]);
  });

  it('passes an empty email list through for the function to handle', async () => {
    const queryRaw = jest.fn().mockResolvedValue([{ redacted_count: 0 }]);
    const transaction = {
      $queryRaw: queryRaw,
    } as unknown as Prisma.TransactionClient;

    await expect(
      redactAccountAudit(transaction, [], 'usr_01J00000000000000000000000'),
    ).resolves.toBe(0);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});
