import type { PrismaClient } from '@prisma-client/client';

import { PostgresWritingChartRevocationCheck } from './postgres-writing-chart-revocation-check';

const ASSET_ID = 'chart_01J00000000000000000000001';

describe('PostgresWritingChartRevocationCheck', () => {
  it('reports revoked assets when a requested audit row exists and fails closed on outages', async () => {
    const findFirst = jest
      .fn()
      .mockResolvedValueOnce({ id: 'wra_01J00000000000000000000001' })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('db down'));
    const check = new PostgresWritingChartRevocationCheck({
      writingChartRevocationAudit: { findFirst },
    } as unknown as PrismaClient);

    await expect(check.isRevoked(ASSET_ID)).resolves.toBe(true);
    await expect(check.isRevoked(ASSET_ID)).resolves.toBe(false);
    await expect(check.isRevoked(ASSET_ID)).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { assetId: ASSET_ID, phase: 'requested' },
      select: { id: true },
    });
  });
});
