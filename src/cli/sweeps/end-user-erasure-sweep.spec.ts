import type { EndUserErasureStore } from '@/modules/privacy/application/end-user-erasure.port';
import { erasureStepFixture } from '../../../test/support/privacy/end-user-erasure-step-fixture';

import { runEndUserErasureSweepCommand } from './end-user-erasure-sweep';

const store: EndUserErasureStore = {
  start: async () => ({ operationId: 'eue_1', created: true }),
  isFenced: async () => true,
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

  it('prints each recorded batch beside the sweep counts', async () => {
    const lines: string[] = [];
    await runEndUserErasureSweepCommand({
      environment: 'production',
      worker: 'cron',
      store: {
        ...store,
        claim: async () => [
          {
            operationId: 'eue_1',
            environment: 'production',
            stepName: 'idempotency_records',
            claimToken: '1',
            subject: { organizationId: 'org_acme', endUserId: 'learner-1' },
            fenceStartedAt: new Date('2026-12-15T12:00:00Z'),
            cursor: undefined,
            attempts: 1,
          },
        ],
      },
      steps: erasureStepFixture({
        idempotencyRecords: {
          eraseBatch: async () => ({ erased: 2, pending: 3 }),
        },
      }),
      emit: (line) => lines.push(line),
    });

    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      claimed: 1,
      recorded: 1,
      batches: [
        {
          environment: 'production',
          stepName: 'idempotency_records',
          status: 'progress',
          batch: { erased: 2, pending: 3 },
        },
      ],
    });
  });
});
