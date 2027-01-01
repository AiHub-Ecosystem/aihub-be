import { speakingAudioStagingObjectKey } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { EraseSpeakingAudio } from './erase-speaking-audio';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioErasureCandidate,
  SpeakingAudioErasureRepositoryPort,
} from './speaking-audio-upload.port';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const SUBJECT = { organizationId: 'org_acme', endUserId: 'learner-1' };

function candidate(
  overrides: Partial<SpeakingAudioErasureCandidate> = {},
): SpeakingAudioErasureCandidate {
  return {
    kind: 'asset',
    assetId: 'aud_01J00000000000000000000001',
    organizationId: 'org_acme',
    endUserId: 'learner-1',
    environment: 'production',
    objectKey: 'orgs/org_acme/speaking/aud_01J00000000000000000000001/original',
    status: 'accepted',
    expiresAt: NOW,
    publicationLeaseExpiresAt: null,
    stagingCleanupPending: false,
    ...overrides,
  };
}

function erase(
  candidates: readonly SpeakingAudioErasureCandidate[],
  options: {
    readonly deleteFails?: boolean;
    readonly failingKeys?: ReadonlySet<string>;
  } = {},
) {
  const deleted: string[] = [];
  const removed: string[] = [];
  const objects = new Set(
    candidates.flatMap((item) => [
      `${item.environment}:${item.objectKey}`,
      ...(item.stagingCleanupPending
        ? [
            `${item.environment}:${speakingAudioStagingObjectKey(item.organizationId, item.assetId)}`,
          ]
        : []),
    ]),
  );
  const repository: SpeakingAudioErasureRepositoryPort = {
    erasureCandidates: async (_subject, limit) =>
      candidates
        .filter((item) => !removed.includes(item.assetId))
        .slice(0, limit),
    countByEndUser: async () => candidates.length - removed.length,
    removeErasedAudio: async (item) => {
      removed.push(item.assetId);
      return true;
    },
  };
  const storage = {
    deleteObject: async ({ environment, objectKey }) => {
      if (
        options.deleteFails === true ||
        options.failingKeys?.has(objectKey) === true
      ) {
        throw new Error('storage unavailable');
      }
      deleted.push(objectKey);
      objects.delete(`${environment}:${objectKey}`);
    },
  } satisfies Pick<SpeakingAudioAssetStoragePort, 'deleteObject'>;
  const useCase = new EraseSpeakingAudio(repository, storage, async () => NOW);
  return {
    deleted,
    removed,
    objects,
    repository,
    retry: () => useCase.execute(SUBJECT, 2),
    result: useCase.execute(SUBJECT, 2),
  };
}

describe('EraseSpeakingAudio', () => {
  it.each(['production', 'sandbox'] as const)(
    'erases published and pending staging objects in %s before completing',
    async (environment) => {
      const asset = candidate({
        environment,
        objectKey:
          'orgs/org_acme/speaking/aud_01J00000000000000000000001/publication/pub_00000000-0000-0000-0000-000000000001',
        stagingCleanupPending: true,
      });
      const { result, deleted, removed, objects, retry } = erase([asset]);

      await expect(result).resolves.toEqual({ erased: 1, pending: 0 });
      expect(deleted).toHaveLength(2);
      expect(deleted).toEqual(
        expect.arrayContaining([
          asset.objectKey,
          speakingAudioStagingObjectKey(asset.organizationId, asset.assetId),
        ]),
      );
      expect(objects.size).toBe(0);
      expect(removed).toEqual([asset.assetId]);
      await expect(retry()).resolves.toEqual({ erased: 0, pending: 0 });
    },
  );

  it.each(['staging', 'published'] as const)(
    'retains the staging obligation if the %s delete fails and retries safely',
    async (failedObject) => {
      const asset = candidate({ stagingCleanupPending: true });
      const failingKey =
        failedObject === 'staging'
          ? speakingAudioStagingObjectKey(asset.organizationId, asset.assetId)
          : asset.objectKey;
      const failingKeys = new Set([failingKey]);
      const { result, removed, objects, repository, retry } = erase([asset], {
        failingKeys,
      });

      await expect(result).rejects.toMatchObject({
        code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
      });
      expect(removed).toEqual([]);
      expect(objects.has(`${asset.environment}:${failingKey}`)).toBe(true);
      await expect(repository.erasureCandidates(SUBJECT, 2)).resolves.toEqual([
        asset,
      ]);

      failingKeys.clear();
      await expect(retry()).resolves.toEqual({ erased: 1, pending: 0 });
      expect(removed).toEqual([asset.assetId]);
      expect(objects.size).toBe(0);
    },
  );

  it('deletes each object before its row and reports the batch counts', async () => {
    const { result, deleted, removed } = erase([
      candidate(),
      candidate({
        kind: 'intent',
        assetId: 'aud_01J00000000000000000000002',
        objectKey:
          'orgs/org_acme/speaking/aud_01J00000000000000000000002/original',
        status: 'open',
        expiresAt: new Date(NOW.getTime() - 10 * 60_000),
      }),
    ]);

    await expect(result).resolves.toEqual({ erased: 2, pending: 0 });
    expect(deleted).toHaveLength(2);
    expect(removed).toEqual([
      'aud_01J00000000000000000000001',
      'aud_01J00000000000000000000002',
    ]);
  });

  it('counts the audio beyond its limit as pending', async () => {
    const { result } = erase([
      candidate(),
      candidate({ assetId: 'aud_01J00000000000000000000002' }),
      candidate({ assetId: 'aud_01J00000000000000000000003' }),
    ]);

    await expect(result).resolves.toEqual({ erased: 2, pending: 1 });
  });

  it('keeps an intent pending while its upload URL or publication lease is live', async () => {
    const { result, deleted, removed } = erase([
      candidate({
        kind: 'intent',
        status: 'open',
        expiresAt: new Date(NOW.getTime() + 60_000),
      }),
      candidate({
        kind: 'intent',
        assetId: 'aud_01J00000000000000000000003',
        status: 'open',
        expiresAt: new Date(NOW.getTime() - 10 * 60_000),
        publicationLeaseExpiresAt: new Date(NOW.getTime() + 30_000),
      }),
    ]);

    await expect(result).resolves.toEqual({ erased: 0, pending: 2 });
    expect(deleted).toEqual([]);
    expect(removed).toEqual([]);
  });

  it('keeps the row when the object delete fails', async () => {
    const { result, removed } = erase([candidate()], { deleteFails: true });

    await expect(result).rejects.toMatchObject({
      code: 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
    });
    expect(removed).toEqual([]);
  });
});
