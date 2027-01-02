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
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const key of [
      'AIHUB_SPEAKING_PRIVACY_ERASURE_URL',
      'AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE',
      'AIHUB_WRITING_PRIVACY_ERASURE_URL',
      'AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE',
    ]) {
      const saved = originalEnv[key];
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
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

  it('reads Speaking erasure settings on each call and uses speaking_provider_unavailable for retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aihub-speaking-erasure-'));
    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, 'speaking-secret\n', 'utf8');
    process.env['AIHUB_SPEAKING_PRIVACY_ERASURE_URL'] = 'https://speaking.test';
    process.env['AIHUB_SPEAKING_PRIVACY_ERASURE_TOKEN_FILE'] = tokenFile;
    const fetchMock = jest.fn(
      async () =>
        new Response(null, { status: 503, headers: { 'Retry-After': '5' } }),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    try {
      const composed = steps(() =>
        chartStorage({
          deleteStagingObject: async () => undefined,
          deletePublishedObject: async () => undefined,
        }),
      );

      await expect(
        composed.steps.speakingProvider({ subject: SUBJECT }),
      ).resolves.toEqual({
        kind: 'unresolved',
        errorCode: 'speaking_provider_unavailable',
        notBefore: new Date('2026-12-15T12:00:05.000Z'),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      writeFileSync(tokenFile, '', 'utf8');
      await expect(
        composed.steps.speakingProvider({ subject: SUBJECT }),
      ).resolves.toEqual({
        kind: 'action_required',
        errorCode: 'not_configured',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps writing_provider_unavailable for Writing retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aihub-writing-erasure-'));
    const tokenFile = join(dir, 'token');
    writeFileSync(tokenFile, 'writing-secret\n', 'utf8');
    process.env['AIHUB_WRITING_PRIVACY_ERASURE_URL'] = 'https://writing.test';
    process.env['AIHUB_WRITING_PRIVACY_ERASURE_TOKEN_FILE'] = tokenFile;
    const fetchMock = jest.fn(
      async () =>
        new Response(null, { status: 503, headers: { 'Retry-After': '10' } }),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    try {
      const composed = steps(() =>
        chartStorage({
          deleteStagingObject: async () => undefined,
          deletePublishedObject: async () => undefined,
        }),
      );

      await expect(
        composed.steps.writingProvider({ useDev: false, subject: SUBJECT }),
      ).resolves.toEqual({
        kind: 'unresolved',
        errorCode: 'writing_provider_unavailable',
        notBefore: new Date('2026-12-15T12:00:10.000Z'),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
