import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioCleanupCandidate,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import {
  type SpeakingAudioEnvironment,
  type SpeakingAudioUploadIntent,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  InMemorySpeakingCleanup,
  speakingIntentCleanupCandidate,
} from '../../../test/support/speaking/in-memory-speaking-cleanup';

import { runSpeakingAudioUploadSweepCommand } from './speaking-audio-upload-sweep';

const NOW = new Date('2026-10-03T04:00:00.000Z');
const GRACE_MS = 24 * 60 * 60 * 1000;

function intent(
  n: number,
  overrides: Partial<SpeakingAudioUploadIntent> = {},
): SpeakingAudioUploadIntent {
  const assetId = `aud_01J000000000000000000000${String(n).padStart(2, '0')}`;
  const createdAt = new Date(NOW.getTime() - 2 * GRACE_MS);
  return {
    assetId,
    organizationId: 'org_test',
    endUserId: `student-${n}`,
    environment: n % 2 === 0 ? 'sandbox' : 'production',
    objectKey: `orgs/org_test/speaking/${assetId}/original`,
    contentType: 'audio/wav',
    byteSize: 1_024,
    createdAt,
    expiresAt: new Date(NOW.getTime() - GRACE_MS - 1),
    status: 'open',
    ...overrides,
  };
}

class FakeStorage implements SpeakingAudioAssetStoragePort {
  readonly deleted: string[] = [];
  readonly objects = new Set<string>();
  readonly fail = new Set<string>();
  closed = false;

  async close(): Promise<void> {
    this.closed = true;
  }

  async readObject(): Promise<never> {
    throw new Error('not used by cleanup');
  }

  async createUploadUrl(): Promise<never> {
    throw new Error('not used by cleanup');
  }

  async copyObject(): Promise<void> {
    throw new Error('not used by cleanup');
  }

  async describeObject(): Promise<never> {
    throw new Error('not used by cleanup');
  }

  async deleteObject(input: {
    readonly environment: SpeakingAudioEnvironment;
    readonly objectKey: string;
  }): Promise<void> {
    if (this.fail.has(input.objectKey)) throw new Error('storage unavailable');
    this.deleted.push(input.objectKey);
    this.objects.delete(`${input.environment}:${input.objectKey}`);
  }
}

type StagingCleanupRepository = Required<
  Pick<
    SpeakingAudioUploadRepositoryPort,
    'stagingCleanupCandidates' | 'stagingCleanupDone'
  >
>;

class FakeRepository
  extends InMemorySpeakingCleanup
  implements StagingCleanupRepository
{
  closed = false;

  async close(): Promise<void> {
    this.closed = true;
  }

  readonly stagingCleanupCandidates: StagingCleanupRepository['stagingCleanupCandidates'] =
    async ({ limit }) =>
      this.rows
        .filter(
          (row) => row.kind === 'asset' && row.stagingCleanupPending === true,
        )
        .slice(0, limit);

  readonly stagingCleanupDone: StagingCleanupRepository['stagingCleanupDone'] =
    async (input) => {
      this.rows = this.rows.map((row) =>
        row.assetId === input.assetId &&
        row.organizationId === input.organizationId &&
        row.environment === input.environment
          ? { ...row, stagingCleanupPending: false }
          : row,
      );
      return true;
    };
}

function run(
  intents: readonly SpeakingAudioUploadIntent[],
  dryRun: boolean,
  assets: readonly SpeakingAudioCleanupCandidate[] = [],
) {
  const repository = new FakeRepository([
    ...intents.map(speakingIntentCleanupCandidate),
    ...assets,
  ]);
  const storage = new FakeStorage();
  const output: string[] = [];
  const result = runSpeakingAudioUploadSweepCommand({
    databaseUrl: 'postgres://unused',
    dryRun,
    repository,
    storage,
    emit: (line) => output.push(line),
    now: () => NOW,
  });
  return { result, repository, storage, output };
}

describe('Speaking Audio upload cleanup command', () => {
  it.each([false, true])(
    'retries accepted staging cleanup without deleting retained audio (dryRun=%s)',
    async (dryRun) => {
      const accepted = intent(4);
      const asset: SpeakingAudioCleanupCandidate = {
        ...speakingIntentCleanupCandidate(accepted),
        kind: 'asset',
        status: 'accepted',
        createdAt: new Date(NOW.getTime() - GRACE_MS),
        expiresAt: new Date(NOW.getTime() + 29 * GRACE_MS),
        stagingCleanupPending: true,
      };
      const stagingKey = speakingAudioStagingObjectKey(
        asset.organizationId,
        asset.assetId,
      );
      const { result, repository, storage, output } = run([], dryRun, [asset]);
      storage.objects.add(`${asset.environment}:${asset.objectKey}`);
      storage.objects.add(`${asset.environment}:${stagingKey}`);

      await expect(result).resolves.toEqual({
        scanned: 0,
        eligible: 0,
        deleted: 0,
        failed: 0,
        dryRun,
        ceilingExceeded: false,
      });
      expect(repository.rows).toEqual([
        { ...asset, stagingCleanupPending: dryRun },
      ]);
      expect(
        storage.objects.has(`${asset.environment}:${asset.objectKey}`),
      ).toBe(true);
      expect(storage.objects.has(`${asset.environment}:${stagingKey}`)).toBe(
        dryRun,
      );
      expect(storage.deleted).toEqual(dryRun ? [] : [stagingKey]);
      expect(output).toEqual([
        JSON.stringify({
          scanned: 0,
          eligible: 0,
          deleted: 0,
          failed: 0,
          dryRun,
          ceilingExceeded: false,
          cutoff_source: 'process',
        }),
      ]);
      expect(output.join('')).not.toContain(asset.endUserId);
      expect(output.join('')).not.toContain(stagingKey);
      expect(repository.closed).toBe(true);
      expect(storage.closed).toBe(true);
    },
  );

  it('applies the expiry grace, retries rejected deletes, and emits no keys', async () => {
    const expired = intent(1);
    const tooYoung = intent(2, {
      expiresAt: new Date(NOW.getTime() - GRACE_MS + 1),
    });
    const rejected = intent(3, { status: 'rejected', expiresAt: NOW });
    const { result, repository, storage, output } = run(
      [expired, tooYoung, rejected],
      false,
    );
    storage.fail.add(expired.objectKey);

    await expect(result).resolves.toEqual({
      scanned: 2,
      eligible: 2,
      deleted: 1,
      failed: 1,
      dryRun: false,
      ceilingExceeded: false,
    });
    expect(storage.deleted).toEqual([
      speakingAudioStagingObjectKey(expired.organizationId, expired.assetId),
      speakingAudioStagingObjectKey(rejected.organizationId, rejected.assetId),
      rejected.objectKey,
    ]);
    expect(repository.rows.map((row) => row.assetId)).toEqual([
      expired.assetId,
      tooYoung.assetId,
    ]);
    expect(repository.closed).toBe(true);
    expect(storage.closed).toBe(true);
    expect(output).toEqual([
      JSON.stringify({
        scanned: 2,
        eligible: 2,
        deleted: 1,
        failed: 1,
        dryRun: false,
        ceilingExceeded: false,
        cutoff_source: 'process',
      }),
    ]);
    expect(output.join('')).not.toContain(expired.objectKey);
    expect(output.join('')).not.toContain(expired.endUserId);
  });

  it('dry-runs every page without deleting or consuming intents', async () => {
    const candidates = Array.from({ length: 501 }, (_, index) =>
      intent(index + 1, { status: 'rejected' }),
    );
    const { result, repository, storage } = run(candidates, true);

    await expect(result).resolves.toMatchObject({
      scanned: 501,
      eligible: 501,
      deleted: 0,
      failed: 0,
      dryRun: true,
    });
    expect(repository.rows).toHaveLength(501);
    expect(storage.deleted).toEqual([]);
  });
});
