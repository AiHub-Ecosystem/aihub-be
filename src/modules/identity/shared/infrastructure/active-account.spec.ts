import type { PrismaTransactionClient } from '@/modules/persistence/persistence.module';
import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';

import { findActiveAccountId } from './active-account';

describe('findActiveAccountId', () => {
  it('finds an account by exact username and active status', async () => {
    const query = jest.fn().mockResolvedValue([{ id: 'usr_1' }]);
    const client = prismaFromLegacyUnsafe({
      invalidated: false,
      $queryRawUnsafe: query,
    }) as PrismaTransactionClient;

    await expect(findActiveAccountId(client, 'Operator')).resolves.toBe(
      'usr_1',
    );
    expect(query).toHaveBeenCalledWith(expect.any(String), 'Operator');
  });
});
