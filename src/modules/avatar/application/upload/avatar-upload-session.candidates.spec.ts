import type { AvatarStoragePort } from '@/modules/avatar/application/avatar-storage.port';
import { avatarObjectKey } from '@/modules/avatar/domain/avatar';
import type { UploadSessionCleanupCandidate } from '@/modules/uploads/public';
import { AvatarCoreCandidateSource } from './avatar-upload-session.candidates';

const USER = 'usr_01J00000000000000000000000';
const ASSET = 'ava_01J00000000000000000000001';
const KEY = avatarObjectKey(USER, ASSET);
const NOW = new Date('2026-12-20T00:00:00.010Z');

function candidate(): UploadSessionCleanupCandidate<'production'> {
  return {
    kind: 'intent',
    assetId: ASSET,
    environment: 'production',
    stagingKey: KEY,
    publishedKey: KEY,
    createdAt: new Date(0),
  };
}

function setup(recorded: ReadonlySet<string>) {
  const deleted: string[] = [];
  const repository = {
    recordedObjectKeys: async () => recorded,
  };
  const storage = {
    async *listObjects() {},
    async *listStagingObjects() {},
    async deleteObject(key: string) {
      deleted.push(key);
    },
    async deleteStagingObject(key: string) {
      deleted.push(key);
    },
  } satisfies Pick<
    AvatarStoragePort,
    | 'listObjects'
    | 'listStagingObjects'
    | 'deleteObject'
    | 'deleteStagingObject'
  >;
  return {
    source: new AvatarCoreCandidateSource(repository, storage),
    deleted,
  };
}

describe('AvatarCoreCandidateSource cleanup', () => {
  it('deletes an unrecorded candidate through the supplied cleanup storage', async () => {
    const { source, deleted } = setup(new Set());
    const cleanup = {
      deleteStagingObject: async () => {
        deleted.push('staging');
      },
      deletePublishedObject: async () => {
        deleted.push('published');
      },
    };

    await expect(
      source.removeCleanupCandidate(candidate(), cleanup),
    ).resolves.toBe('deleted');
    expect(deleted).toEqual(['staging', 'published']);
  });

  it('keeps an object an Avatar record still names', async () => {
    const { source, deleted } = setup(new Set([KEY]));
    const cleanup = {
      deleteStagingObject: async () => {
        deleted.push('staging');
      },
      deletePublishedObject: async () => {
        deleted.push('published');
      },
    };

    await expect(
      source.removeCleanupCandidate(candidate(), cleanup),
    ).resolves.toBe('skipped');
    expect(deleted).toEqual([]);
  });

  it('does not report a candidate removed when object deletion fails', async () => {
    const { source } = setup(new Set());
    const cleanup = {
      deleteStagingObject: async () => undefined,
      deletePublishedObject: async () => {
        throw new Error('storage unavailable');
      },
    };

    await expect(
      source.removeCleanupCandidate(candidate(), cleanup),
    ).resolves.toBe('failed');
  });

  it('only lists objects old enough to be orphans', async () => {
    const listed = [
      { objectKey: KEY, lastModified: new Date(NOW.getTime() - 2) },
      {
        objectKey: avatarObjectKey(USER, 'ava_01J00000000000000000000002'),
        lastModified: new Date(NOW.getTime() + 1),
      },
    ];
    const source = new AvatarCoreCandidateSource(
      { recordedObjectKeys: async () => new Set() },
      {
        async *listObjects() {
          yield* listed;
        },
        async *listStagingObjects() {},
        async deleteObject() {},
        async deleteStagingObject() {},
      },
    );

    await expect(
      source.cleanupCandidates({
        now: NOW,
        orphanBefore: NOW,
        limit: 10,
      }),
    ).resolves.toEqual([
      expect.objectContaining({ assetId: ASSET, stagingKey: KEY }),
    ]);
  });

  it('stops the storage listing once the page is filled', async () => {
    let yielded = 0;
    let drainedFinal = false;
    let drainedStaging = false;
    const source = new AvatarCoreCandidateSource(
      { recordedObjectKeys: async () => new Set() },
      {
        async *listObjects() {
          try {
            for (let index = 0; index < 10; index += 1) {
              yielded += 1;
              yield {
                objectKey: avatarObjectKey(
                  USER,
                  `ava_01J000000000000000000000${String(index).padStart(2, '0')}`,
                ),
                lastModified: new Date(0),
              };
            }
          } finally {
            drainedFinal = true;
          }
        },
        async *listStagingObjects() {
          try {
            yield* [];
          } finally {
            drainedStaging = true;
          }
        },
        async deleteObject() {},
        async deleteStagingObject() {},
      },
    );

    await expect(
      source.cleanupCandidates({
        now: NOW,
        orphanBefore: NOW,
        limit: 2,
      }),
    ).resolves.toHaveLength(2);
    expect(yielded).toBe(2);
    expect(drainedFinal).toBe(true);
    expect(drainedStaging).toBe(false);
  });
});
