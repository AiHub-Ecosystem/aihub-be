import type {
  WritingChartErasureCandidate,
  WritingChartErasureRepositoryPort,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import { EraseWritingChartUploads } from './erase-writing-chart-uploads';

const NOW = new Date('2026-11-30T12:00:00.000Z');
// The last upload URL is signed before the intent expires and lives 5 minutes.
const URL_CLOSED = new Date(NOW.getTime() - 5 * 60_000);
const LEASE_ENDED = new Date(NOW.getTime() - 30_000);

function upload(
  status: WritingChartErasureCandidate['status'],
  times: { readonly expiresAt: Date; readonly publicationStartedAt?: Date },
): WritingChartErasureCandidate {
  return {
    assetId: `chart_${status}`,
    organizationId: 'org_a',
    endUserId: 'learner-a',
    environment: 'production',
    stagingKey: `writing-charts/chart_${status}/staging`,
    publishedKey: `writing-charts/chart_${status}/published`,
    generationKey: null,
    status,
    expiresAt: times.expiresAt,
    publicationStartedAt: times.publicationStartedAt ?? null,
  };
}

function erase(
  uploads: readonly WritingChartErasureCandidate[],
  options: {
    readonly removed?: 'deleted' | 'pending' | 'absent';
    readonly failingKey?: string;
  } = {},
) {
  const deletedKeys: string[] = [];
  const remove = async (key: string) => {
    if (key === options.failingKey) throw new Error('storage timed out');
    deletedKeys.push(key);
  };
  let remaining = uploads.length;
  const repository: WritingChartErasureRepositoryPort = {
    erasureCandidates: async (_subject, limit) => uploads.slice(0, limit),
    countByEndUser: async () => remaining,
    removeErasedUpload: async () => {
      const outcome = options.removed ?? 'deleted';
      if (outcome !== 'pending') remaining -= 1;
      return outcome;
    },
  };
  const useCase = new EraseWritingChartUploads(
    repository,
    {
      deleteStagingObject: ({ stagingKey }) => remove(stagingKey),
      deletePublishedObject: ({ publishedKey }) => remove(publishedKey),
    },
    async () => NOW,
  );
  return {
    deletedKeys,
    result: useCase.execute(
      {
        organizationId: 'org_a',
        endUserId: 'learner-a',
      },
      2,
    ),
  };
}

describe('EraseWritingChartUploads', () => {
  it('erases an upload once its lease and its last upload URL have both ended', async () => {
    const { result, deletedKeys } = erase([
      upload('publishing', {
        expiresAt: URL_CLOSED,
        publicationStartedAt: LEASE_ENDED,
      }),
      upload('published', { expiresAt: URL_CLOSED }),
    ]);

    await expect(result).resolves.toEqual({ erased: 2, pending: 0 });
    expect(deletedKeys).toHaveLength(4);
  });

  it('reads at most the requested batch size', async () => {
    const seenLimits: number[] = [];
    const repository: WritingChartErasureRepositoryPort = {
      erasureCandidates: async (_subject, limit) => {
        seenLimits.push(limit);
        return [];
      },
      countByEndUser: async () => 0,
      removeErasedUpload: async () => 'deleted',
    };
    const useCase = new EraseWritingChartUploads(
      repository,
      {
        deleteStagingObject: async () => undefined,
        deletePublishedObject: async () => undefined,
      },
      async () => NOW,
    );

    await useCase.execute(
      { organizationId: 'org_a', endUserId: 'learner-a' },
      7,
    );
    expect(seenLimits).toEqual([7]);
  });

  it('counts the uploads beyond its limit as pending', async () => {
    const { result } = erase([
      upload('published', { expiresAt: URL_CLOSED }),
      upload('published', { expiresAt: URL_CLOSED }),
      upload('published', { expiresAt: URL_CLOSED }),
    ]);

    await expect(result).resolves.toEqual({ erased: 2, pending: 1 });
  });

  it('touches no object while a publisher or an upload URL may still write one', async () => {
    const urlOpen = new Date(URL_CLOSED.getTime() + 1);
    const { result, deletedKeys } = erase([
      upload('publishing', {
        expiresAt: URL_CLOSED,
        publicationStartedAt: new Date(LEASE_ENDED.getTime() + 1),
      }),
      // Published within the URL's lifetime: the URL can still overwrite staging.
      upload('published', { expiresAt: urlOpen }),
      upload('rejected', { expiresAt: urlOpen }),
    ]);

    await expect(result).resolves.toEqual({ erased: 0, pending: 3 });
    expect(deletedKeys).toEqual([]);
  });

  it('counts an upload as pending when an object delete fails or the row changed under it', async () => {
    const stuck = upload('published', { expiresAt: URL_CLOSED });

    await expect(
      erase([stuck], { failingKey: stuck.publishedKey }).result,
    ).resolves.toEqual({
      erased: 0,
      pending: 1,
      reason_code: 'chart_store_unavailable',
    });
    await expect(
      erase([stuck], { removed: 'pending' }).result,
    ).resolves.toEqual({ erased: 0, pending: 1 });
    await expect(erase([stuck], { removed: 'absent' }).result).resolves.toEqual(
      {
        erased: 0,
        pending: 0,
      },
    );
  });
});
