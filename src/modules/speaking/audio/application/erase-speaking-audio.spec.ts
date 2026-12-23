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
    ...overrides,
  };
}

function erase(
  candidates: readonly SpeakingAudioErasureCandidate[],
  options: { readonly deleteFails?: boolean } = {},
) {
  const deleted: string[] = [];
  const removed: string[] = [];
  const repository: SpeakingAudioErasureRepositoryPort = {
    erasureCandidates: async (_subject, limit) => candidates.slice(0, limit),
    countByEndUser: async () => candidates.length - removed.length,
    removeErasedAudio: async (item) => {
      removed.push(item.assetId);
      return true;
    },
  };
  const storage = {
    deleteObject: async ({ objectKey }: { objectKey: string }) => {
      if (options.deleteFails === true) throw new Error('storage unavailable');
      deleted.push(objectKey);
    },
  } as Pick<SpeakingAudioAssetStoragePort, 'deleteObject'>;
  return {
    deleted,
    removed,
    result: new EraseSpeakingAudio(
      repository,
      storage,
      async () => NOW,
    ).execute(SUBJECT, 2),
  };
}

describe('EraseSpeakingAudio', () => {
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
