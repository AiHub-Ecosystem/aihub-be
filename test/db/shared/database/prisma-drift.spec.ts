import { driftAgainstMigrations } from '../../../../scripts/checks/prisma-drift/prisma-drift.cjs';
import { adminDatabaseUrl } from '../database';

// Its own scratch name, so it never races `bun run check:prisma-drift`.
const SCRATCH_NAME = 'aihub_prisma_drift_spec';

describe('Prisma contract against the real migration history', () => {
  it('agrees with a database built from every migration', async () => {
    const drifted = await driftAgainstMigrations({
      adminUrl: adminDatabaseUrl(),
      scratchName: SCRATCH_NAME,
    });

    expect(drifted).toEqual([]);
  }, 120_000);
});
