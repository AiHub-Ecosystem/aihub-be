import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';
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

function chartStorage(
  deletes: Pick<
    WritingChartUploadStoragePort,
    'deleteStagingObject' | 'deletePublishedObject'
  >,
  close: () => Promise<void> = async () => {},
): WritingChartUploadStoragePort & { close(): Promise<void> } {
  return {
    createUploadUrl: async () => ({
      url: '',
      fields: {},
      expiresAt: new Date(0),
    }),
    inspectObject: async () => undefined,
    publishObject: async () => {},
    publicUrl: ({ publishedKey }) => publishedKey,
    ...deletes,
    close,
  };
}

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
  const runtime = prismaFromLegacyUnsafe({
    ...raw,
    // The repository scopes its read to one Organization through a guarded
    // transaction; this stub runs the callback against the same fake client.
    transaction: async <T>(callback: (transaction: object) => Promise<T>) =>
      await callback(raw),
  });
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
  it('calls the Speaking erasure endpoint once with the configured token', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'speaking-erasure-'));
    const tokenFile = join(temp, 'token');
    writeFileSync(tokenFile, 'synthetic-token');
    const names = [
      'AIHUB_SPEAKING_PRIVACY_ERASURE_URL',
      'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE',
    ] as const;
    const previous = names.map((name) => process.env[name]);
    const fetchImpl = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));
    process.env[names[0]] = 'https://speaking.test';
    process.env[names[1]] = tokenFile;

    try {
      const composed = steps(
        () => ({}) as unknown as WritingChartUploadStoragePort,
      );

      await expect(
        composed.steps.speakingProvider({ subject: SUBJECT }),
      ).resolves.toMatchObject({
        kind: 'completed',
        evidence: { status: 204 },
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const call = fetchImpl.mock.calls[0];
      if (!call) throw new Error('expected one Speaking erasure request');
      const [url, init] = call;
      const headers = new Headers(init?.headers);
      expect(url).toBe('https://speaking.test/v1/privacy/user-data');
      expect(init?.method).toBe('DELETE');
      expect(headers.get('Authorization')).toBe('Bearer synthetic-token');
      expect(headers.get('X-AIHUB-Organization-Id')).toBe(
        SUBJECT.organizationId,
      );
      expect(headers.get('X-AIHUB-User-Id')).toBe(SUBJECT.endUserId);
    } finally {
      fetchImpl.mockRestore();
      names.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name];
        else process.env[name] = previous[index];
      });
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('reports a refused chart delete as pending, not as an empty completed batch', async () => {
    // The step uses only the two delete methods; the rest are never called.
    const outcome = await steps(() =>
      chartStorage({
        deleteStagingObject: async () => {
          throw new Error('store refused the delete');
        },
        deletePublishedObject: async () => undefined,
      }),
    ).steps.writingChartUploads.eraseBatch(SUBJECT, 10);

    expect(outcome).toEqual({
      erased: 0,
      pending: 1,
      reason_code: 'chart_store_unavailable',
    });
  });

  it('records a stable reason without the storage error in step evidence', async () => {
    const composed = steps(() =>
      chartStorage({
        deleteStagingObject: async () => {
          throw new Error('storage connection details');
        },
        deletePublishedObject: async () => undefined,
      }),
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
      return chartStorage(
        {
          deleteStagingObject: async () => {
            throw new Error('store refused the delete');
          },
          deletePublishedObject: async () => undefined,
        },
        async () => {
          closed += 1;
        },
      );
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
