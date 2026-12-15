import type { EndUserErasureStore } from '@/modules/privacy/application/end-user-erasure.port';
import { erasureStepFixture } from '../../../test/support/privacy/end-user-erasure-step-fixture';

import { runEndUserErasureSweepCommand } from './end-user-erasure-sweep';

const store: EndUserErasureStore = {
  start: async () => ({ operationId: 'eue_1', created: true }),
  isFenced: async () => true,
  activeOrganizationExists: async () => true,
  now: async () => new Date('2026-12-15T12:00:00Z'),
  claim: async () => [],
  record: async () => true,
  finalize: async () => 'in_progress',
  status: async () => undefined,
  resume: async () => false,
  abandon: async () => false,
};

describe('end-user erasure sweep command', () => {
  it('prints only the claimed and recorded counts', async () => {
    const lines: string[] = [];
    await expect(
      runEndUserErasureSweepCommand({
        environment: 'production',
        worker: 'cron',
        store,
        steps: erasureStepFixture(),
        emit: (line) => lines.push(line),
      }),
    ).resolves.toEqual({ claimed: 0, recorded: 0 });
    expect(lines).toEqual(['{"claimed":0,"recorded":0}']);
  });
});
