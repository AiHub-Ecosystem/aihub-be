import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import {
  SPEAKING_AUDIO_ORPHAN_GRACE_MS,
  type SpeakingAudioUploadIntent,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { UploadSessionSweep } from '@/modules/uploads/public';
import {
  InMemorySpeakingCleanup,
  speakingIntentCleanupCandidate,
} from '../../../../../test/support/speaking/in-memory-speaking-cleanup';
import { SpeakingAudioCleanupSource } from './speaking-audio-upload-session.adapters';
import { SpeakingAudioCoreStorageAdapter } from './speaking-audio-upload-storage-adapter';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioCleanupCandidate,
} from './speaking-audio-upload.port';
import {
  DELETION_CEILING,
  SpeakingAudioUploadSweep,
} from './speaking-audio-upload.sweep';

const BASE_TIME = new Date('2026-10-01T00:00:00.000Z').getTime();
const SWEEP_NOW = new Date('2026-10-03T00:00:00.000Z');

function intent(
  index: number,
  overrides: Partial<SpeakingAudioUploadIntent> = {},
): SpeakingAudioUploadIntent {
  const assetId = `aud_01J00000000000000000${String(index).padStart(6, '0')}`;
  return {
    assetId,
    organizationId: 'org_test',
    endUserId: 'student-test',
    environment: 'sandbox',
    objectKey: `orgs/org_test/speaking/${assetId}/original`,
    contentType: 'audio/wav',
    byteSize: 1_024,
    createdAt: new Date(BASE_TIME + index * 1_000),
    expiresAt: new Date('2026-10-01T01:00:00.000Z'),
    status: 'open',
    ...overrides,
  };
}

class RecordingStorage implements SpeakingAudioAssetStoragePort {
  readonly deleted: Array<{
    readonly environment: AihubEnvironment;
    readonly objectKey: string;
  }> = [];
  readonly failing = new Set<string>();

  constructor(...initiallyFailing: string[]) {
    for (const key of initiallyFailing) this.failing.add(key);
  }

  async readObject(): Promise<never> {
    throw new Error('not used by sweep');
  }

  async createUploadUrl(): Promise<never> {
    throw new Error('not used by sweep');
  }

  async describeObject(): Promise<never> {
    throw new Error('not used by sweep');
  }

  async copyObject(): Promise<void> {
    throw new Error('not used by sweep');
  }

  async deleteObject(input: {
    readonly environment: AihubEnvironment;
    readonly objectKey: string;
  }): Promise<void> {
    if (this.failing.has(input.objectKey)) {
      throw new Error('storage unavailable');
    }
    this.deleted.push({
      environment: input.environment,
      objectKey: input.objectKey,
    });
  }
}

function makeSweep(rows: readonly SpeakingAudioUploadIntent[]): {
  readonly sweep: SpeakingAudioUploadSweep;
  readonly repository: InMemorySpeakingCleanup;
  readonly storage: RecordingStorage;
} {
  const repository = new InMemorySpeakingCleanup(
    rows.map(speakingIntentCleanupCandidate),
  );
  const storage = new RecordingStorage();
  const sweep = new SpeakingAudioUploadSweep(
    new UploadSessionSweep(
      new SpeakingAudioCleanupSource(repository),
      new SpeakingAudioCoreStorageAdapter(storage),
      { orphanGraceMs: SPEAKING_AUDIO_ORPHAN_GRACE_MS },
      DELETION_CEILING,
      2,
    ),
  );
  return { sweep, repository, storage };
}

function makeCandidateSweep(rows: readonly SpeakingAudioCleanupCandidate[]) {
  const repository = new InMemorySpeakingCleanup(rows);
  const storage = new RecordingStorage();
  const sweep = new SpeakingAudioUploadSweep(
    new UploadSessionSweep(
      new SpeakingAudioCleanupSource(repository),
      new SpeakingAudioCoreStorageAdapter(storage),
      { orphanGraceMs: SPEAKING_AUDIO_ORPHAN_GRACE_MS },
      DELETION_CEILING,
      2,
    ),
  );
  return { sweep, repository, storage };
}

function acceptedAsset(
  retentionExpiresAt: Date,
  stagingCleanupPending = false,
): SpeakingAudioCleanupCandidate {
  const assetId = 'aud_01J000000000000000000000001';
  return {
    kind: 'asset',
    candidateId: assetId,
    assetId,
    organizationId: 'org_test',
    endUserId: 'student-test',
    environment: 'sandbox',
    objectKey: `orgs/org_test/speaking/${assetId}/original`,
    createdAt: new Date('2026-09-01T00:00:00.000Z'),
    expiresAt: retentionExpiresAt,
    status: 'accepted',
    stagingCleanupPending,
  };
}

describe('SpeakingAudioUploadSweep', () => {
  it('deletes an accepted asset at its retention deadline and retries a failed delete', async () => {
    const row = acceptedAsset(SWEEP_NOW, true);
    const { sweep, repository, storage } = makeCandidateSweep([row]);
    storage.failing.add(row.objectKey);

    await expect(
      sweep.run({ dryRun: false, now: SWEEP_NOW }),
    ).resolves.toMatchObject({ deleted: 0, failed: 1 });
    expect(repository.rows).toEqual([row]);

    repository.advanceTime(61_000);
    storage.failing.clear();
    await expect(
      sweep.run({ dryRun: false, now: SWEEP_NOW }),
    ).resolves.toMatchObject({ deleted: 1, failed: 0 });
    expect(repository.rows).toEqual([]);
    expect(storage.deleted).toHaveLength(3);
    expect(storage.deleted).toEqual(
      expect.arrayContaining([
        { environment: 'sandbox', objectKey: row.objectKey },
        {
          environment: 'sandbox',
          objectKey: speakingAudioStagingObjectKey(
            row.organizationId,
            row.assetId,
          ),
        },
      ]),
    );
  });

  it('keeps an accepted asset until its 30-day deadline', async () => {
    const row = acceptedAsset(new Date(SWEEP_NOW.getTime() + 1));
    const { sweep, repository, storage } = makeCandidateSweep([row]);

    await expect(
      sweep.run({ dryRun: false, now: SWEEP_NOW }),
    ).resolves.toMatchObject({ scanned: 0, deleted: 0, failed: 0 });
    expect(repository.rows).toEqual([row]);
    expect(storage.deleted).toEqual([]);
  });

  it('removes an expired intent row and deletes its staging and final objects', async () => {
    const row = intent(1);
    const { sweep, repository, storage } = makeSweep([row]);

    await expect(sweep.run({ dryRun: false, now: SWEEP_NOW })).resolves.toEqual(
      {
        scanned: 1,
        eligible: 1,
        deleted: 1,
        failed: 0,
        dryRun: false,
        ceilingExceeded: false,
      },
    );
    expect(repository.rows).toEqual([]);
    expect(storage.deleted).toHaveLength(2);
    expect(storage.deleted).toEqual(
      expect.arrayContaining([
        {
          environment: 'sandbox',
          objectKey: speakingAudioStagingObjectKey(
            row.organizationId,
            row.assetId,
          ),
        },
        { environment: 'sandbox', objectKey: row.objectKey },
      ]),
    );
  });

  it.each(['staging', 'published'] as const)(
    'keeps an intent row when %s object deletion fails so a later sweep can retry it',
    async (failedKeyKind) => {
      const row = intent(1);
      const stagingKey = speakingAudioStagingObjectKey(
        row.organizationId,
        row.assetId,
      );
      const failedKey =
        failedKeyKind === 'staging' ? stagingKey : row.objectKey;
      const { sweep, repository, storage } = makeSweep([row]);
      storage.failing.add(failedKey);

      await expect(
        sweep.run({ dryRun: false, now: SWEEP_NOW }),
      ).resolves.toEqual({
        scanned: 1,
        eligible: 1,
        deleted: 0,
        failed: 1,
        dryRun: false,
        ceilingExceeded: false,
      });
      expect(repository.rows.map((r) => r.assetId)).toEqual([row.assetId]);
      expect(storage.deleted.some((item) => item.objectKey === failedKey)).toBe(
        false,
      );

      // Another worker reclaims interrupted cleanup only after the 60 s lease expires.
      repository.advanceTime(61_000);
      storage.failing.clear();
      await expect(
        sweep.run({ dryRun: false, now: SWEEP_NOW }),
      ).resolves.toMatchObject({
        deleted: 1,
        failed: 0,
        ceilingExceeded: false,
      });
      expect(repository.rows).toEqual([]);
      expect(
        storage.deleted.some((item) => item.objectKey === row.objectKey),
      ).toBe(true);
      expect(
        storage.deleted.some((item) => item.objectKey === stagingKey),
      ).toBe(true);
    },
  );

  it('does not claim or delete rows during a dry run', async () => {
    const row = intent(1);
    const { sweep, repository, storage } = makeSweep([row]);

    await expect(sweep.run({ dryRun: true, now: SWEEP_NOW })).resolves.toEqual({
      scanned: 1,
      eligible: 1,
      deleted: 0,
      failed: 0,
      dryRun: true,
      ceilingExceeded: false,
    });
    expect(repository.rows.map((r) => r.assetId)).toEqual([row.assetId]);
    expect(storage.deleted).toEqual([]);
  });

  it.each([
    {
      candidateCount: 1_000,
      expectedDeleted: 1_000,
      expectedObjectDeletes: 2_000,
      ceilingExceeded: false,
    },
    {
      candidateCount: 1_001,
      expectedDeleted: 0,
      expectedObjectDeletes: 0,
      ceilingExceeded: true,
    },
  ])(
    'enforces the 2,000-object-key ceiling across pages ($candidateCount intents)',
    async ({
      candidateCount,
      expectedDeleted,
      expectedObjectDeletes,
      ceilingExceeded,
    }) => {
      const rows = Array.from({ length: candidateCount }, (_, index) =>
        intent(index + 1, {
          expiresAt: new Date('2026-10-01T02:00:00.000Z'),
        }),
      );
      const { sweep, repository, storage } = makeSweep(rows);

      await expect(
        sweep.run({
          dryRun: false,
          now: SWEEP_NOW,
        }),
      ).resolves.toEqual({
        scanned: candidateCount,
        eligible: candidateCount,
        deleted: expectedDeleted,
        failed: 0,
        dryRun: false,
        ceilingExceeded,
      });
      expect(storage.deleted).toHaveLength(expectedObjectDeletes);
      expect(repository.rows).toHaveLength(candidateCount - expectedDeleted);
    },
  );
});
