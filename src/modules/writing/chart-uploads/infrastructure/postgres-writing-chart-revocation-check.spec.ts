import { PostgresWritingChartRevocationCheck } from './postgres-writing-chart-revocation-check';

const ASSET_ID = 'chart_01J00000000000000000000001';

describe('PostgresWritingChartRevocationCheck', () => {
  it('reports revoked assets when a requested audit row exists and fails closed on outages', async () => {
    const first = jest
      .fn()
      .mockResolvedValueOnce({ id: 'wra_01J00000000000000000000001' })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('db down'));
    const select = jest.fn(() => ({ first }));
    const where = jest.fn(() => ({ select }));
    const check = new PostgresWritingChartRevocationCheck({
      orm: {
        public: {
          WritingChartRevocationAudit: { where },
        },
      },
    });

    await expect(check.isRevoked(ASSET_ID)).resolves.toBe(true);
    await expect(check.isRevoked(ASSET_ID)).resolves.toBe(false);
    await expect(check.isRevoked(ASSET_ID)).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
    });
    expect(where).toHaveBeenCalledWith({
      assetId: ASSET_ID,
      phase: 'requested',
    });
    expect(select).toHaveBeenCalledWith('id');
  });
});
