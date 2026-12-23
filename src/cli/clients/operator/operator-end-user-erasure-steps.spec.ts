import { endUserErasureStepExecutors } from '@/modules/privacy/public/end-user-erasure';
import type { WritingChartErasureCandidate } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import type { WritingChartUploadStoragePort } from '@/modules/writing/public/chart-uploads';

import { operatorErasureSteps } from './operator-end-user-erasure-steps';

// #2259: the chart step must report pending uploads. Counted as `erased` only,
// a refused store delete read as an empty completed batch and the step
// finished while the subject's chart row and objects survived.

const SUBJECT = { organizationId: 'org_acme', endUserId: 'learner-1' };
const CANDIDATE: WritingChartErasureCandidate = {
  assetId: 'chart_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  organizationId: SUBJECT.organizationId,
  endUserId: SUBJECT.endUserId,
  environment: 'production',
  stagingKey: 'writing-charts/chart_01ARZ3NDEKTSV4RRFFQ69G5FAV/staging',
  publishedKey: 'writing-charts/chart_01ARZ3NDEKTSV4RRFFQ69G5FAV/published',
  generationKey: null,
  status: 'published',
  expiresAt: new Date('2026-12-15T11:00:00Z'),
  publicationStartedAt: null,
};

function steps(
  chartStorage: Parameters<typeof operatorErasureSteps>[0]['chartStorage'],
) {
  const raw = {
    $queryRawUnsafe: async () => [],
    $executeRawUnsafe: async () => 0,
    writingChartUpload: {
      findMany: async () => [CANDIDATE],
      count: async () => 1,
    },
  };
  const runtime = {
    ...raw,
    // The repository scopes its read to one Organization through a guarded
    // transaction; this stub runs the callback against the same fake client.
    $transaction: async (
      callback: (transaction: typeof raw) => Promise<unknown>,
    ) => await callback(raw),
  } as unknown as Parameters<typeof operatorErasureSteps>[0]['runtime'];
  return operatorErasureSteps({
    runtime,
    chartStorage,
    audioClient: {} as Parameters<
      typeof operatorErasureSteps
    >[0]['audioClient'],
    audioStorage: () => ({
      deleteObject: async () => undefined,
    }),
    releaseSandboxDispatchReservations: async () => undefined,
    databaseNow: async () => new Date('2026-12-15T12:00:00Z'),
  });
}

describe('operatorErasureSteps', () => {
  it('reports a refused chart delete as pending, not as an empty completed batch', async () => {
    // The step uses only the two delete methods; the rest are never called.
    const outcome = await steps(
      () =>
        ({
          deleteStagingObject: async () => {
            throw new Error('store refused the delete');
          },
          deletePublishedObject: async () => undefined,
        }) as unknown as WritingChartUploadStoragePort,
    ).steps.writingChartUploads.eraseBatch(SUBJECT, 10);

    expect(outcome).toEqual({
      erased: 0,
      pending: 1,
      reason_code: 'chart_store_unavailable',
    });
  });

  it('records a stable reason without the storage error in step evidence', async () => {
    const composed = steps(
      () =>
        ({
          deleteStagingObject: async () => {
            throw new Error('storage connection details');
          },
          deletePublishedObject: async () => undefined,
        }) as unknown as WritingChartUploadStoragePort,
    );
    const executor = endUserErasureStepExecutors(composed.steps, {
      batchSize: 10,
    });

    const outcome = await executor.writing_chart_uploads({
      operationId: 'eue_test',
      environment: 'production',
      stepName: 'writing_chart_uploads',
      claimToken: '1',
      subject: SUBJECT,
      fenceStartedAt: new Date('2026-12-15T12:00:00Z'),
      cursor: undefined,
      attempts: 1,
    });

    expect(outcome).toEqual({
      kind: 'progress',
      evidence: {
        erased: 0,
        pending: 1,
        reason_code: 'chart_store_unavailable',
      },
    });
  });

  it('reuses chart storage across batches and closes it after a failed delete', async () => {
    let created = 0;
    let closed = 0;
    const composed = steps(() => {
      created += 1;
      return {
        deleteStagingObject: async () => {
          throw new Error('store refused the delete');
        },
        deletePublishedObject: async () => undefined,
        close: async () => {
          closed += 1;
        },
      } as unknown as WritingChartUploadStoragePort & {
        close(): Promise<void>;
      };
    });

    try {
      for (let batch = 0; batch < 3; batch += 1) {
        await expect(
          composed.steps.writingChartUploads.eraseBatch(SUBJECT, 10),
        ).resolves.toEqual({
          erased: 0,
          pending: 1,
          reason_code: 'chart_store_unavailable',
        });
      }
      expect(created).toBe(1);
    } finally {
      await composed.close();
    }

    expect(closed).toBe(1);
  });
});
