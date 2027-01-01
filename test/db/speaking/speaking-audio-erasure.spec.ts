import { ulid } from 'ulid';

import { EraseSpeakingAudio } from '@/modules/speaking/audio/application/erase-speaking-audio';
import type { SpeakingAudioAssetStoragePort } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import {
  type SpeakingAudioUploadIntent,
  speakingAudioObjectKey,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import { PostgresSpeakingAudioErasureRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-erasure.repository';
import { PostgresSpeakingAudioUploadRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-upload.repository';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const ORG = 'org_audio_erasure';
const OTHER_ORG = 'org_audio_erasure_other';
const USER = 'learner-audio';
const NOW = new Date('2026-12-15T12:00:00Z');
const LATER = new Date(NOW.getTime() + 24 * 60 * 60_000);

describe('Speaking audio erasure', () => {
  const pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  const uploads = new PostgresSpeakingAudioUploadRepository(client);
  const repository = new PostgresSpeakingAudioErasureRepository(client);
  const deleted: string[] = [];
  const storage = {
    deleteObject: async ({ objectKey }: { objectKey: string }) => {
      deleted.push(objectKey);
    },
  } as Pick<SpeakingAudioAssetStoragePort, 'deleteObject'>;

  beforeAll(async () => {
    await resetIdentityTables(pool);
    for (const id of [ORG, OTHER_ORG]) {
      await pool.query(
        `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')`,
        [id],
      );
    }
  });

  afterAll(async () => {
    await client.close();
    await pool.end();
  });

  // The audio tables have no foreign key to organizations, so
  // resetIdentityTables' CASCADE cannot clear rows an earlier spec left
  // behind; the assertion below reads the whole table.
  beforeEach(async () => {
    deleted.length = 0;
    await pool.query(
      'TRUNCATE TABLE speaking_audio_assets, speaking_audio_upload_intents',
    );
  });

  async function intent(
    organizationId: string,
    endUserId: string,
    expiresAt: Date,
    createdAt = new Date(NOW.getTime() - 60_000),
  ): Promise<string> {
    const id = `aud_${ulid()}`;
    const upload: SpeakingAudioUploadIntent = {
      assetId: id,
      organizationId,
      endUserId,
      environment: 'production',
      objectKey: speakingAudioObjectKey(organizationId, id),
      contentType: 'audio/wav',
      byteSize: 1_024,
      createdAt,
      expiresAt:
        expiresAt > createdAt
          ? expiresAt
          : new Date(createdAt.getTime() + 60 * 60_000),
      status: 'open',
    };
    await uploads.createIntent(upload);
    return id;
  }

  async function asset(
    organizationId: string,
    endUserId: string,
  ): Promise<string> {
    const id = await intent(
      organizationId,
      endUserId,
      new Date(NOW.getTime() + 3_600_000),
    );
    await uploads.completeIntent({
      owner: {
        assetId: id,
        organizationId,
        endUserId,
        environment: 'production',
      },
      now: () => NOW,
      prepare: async (upload) => ({
        kind: 'accepted',
        asset: {
          assetId: upload.assetId,
          organizationId: upload.organizationId,
          endUserId: upload.endUserId,
          environment: upload.environment,
          objectKey: upload.objectKey,
          contentType: upload.contentType,
          byteSize: upload.byteSize,
          acceptedAt: NOW,
          retentionExpiresAt: LATER,
        },
      }),
    });
    return id;
  }

  it('erases one subject in bounded batches and leaves other subjects pending', async () => {
    const live = await intent(ORG, USER, new Date(NOW.getTime() + 3_600_000));
    const expired = await intent(
      ORG,
      USER,
      new Date(NOW.getTime() - 10 * 60_000),
      new Date(NOW.getTime() - 2 * 3_600_000),
    );
    const accepted = await asset(ORG, USER);
    await uploads.markStagingCleanupPending({
      assetId: accepted,
      organizationId: ORG,
      environment: 'production',
    });
    const otherUser = await asset(ORG, 'learner-other');
    const otherOrg = await asset(OTHER_ORG, USER);
    const useCase = new EraseSpeakingAudio(
      repository,
      storage,
      async () => NOW,
    );

    await expect(
      useCase.execute({ organizationId: ORG, endUserId: USER }, 10),
    ).resolves.toEqual({ erased: 2, pending: 1 });
    const ids = await pool.query<{ id: string }>(
      `SELECT id FROM speaking_audio_assets
       UNION ALL SELECT id FROM speaking_audio_upload_intents ORDER BY id`,
    );
    expect(ids.rows.map((row) => row.id).sort()).toEqual(
      [live, otherUser, otherOrg].sort(),
    );
    expect(deleted).toHaveLength(3);
    expect(deleted).toEqual(
      expect.arrayContaining([
        speakingAudioObjectKey(ORG, expired),
        speakingAudioObjectKey(ORG, accepted),
        speakingAudioStagingObjectKey(ORG, accepted),
      ]),
    );
  });

  it('keeps an obligation recorded after the asset was selected for erasure', async () => {
    const accepted = await asset(ORG, USER);
    const subject = { organizationId: ORG, endUserId: USER };
    const [selected] = await repository.erasureCandidates(subject, 1);
    if (selected === undefined) throw new Error('Missing erasure candidate');

    await uploads.markStagingCleanupPending({
      assetId: accepted,
      organizationId: ORG,
      environment: 'production',
    });

    await expect(repository.removeErasedAudio(selected, NOW)).resolves.toBe(
      false,
    );
    await expect(repository.countByEndUser(subject)).resolves.toBe(1);

    const useCase = new EraseSpeakingAudio(
      repository,
      storage,
      async () => NOW,
    );
    await expect(useCase.execute(subject, 1)).resolves.toEqual({
      erased: 1,
      pending: 0,
    });
    expect(deleted).toEqual(
      expect.arrayContaining([
        speakingAudioObjectKey(ORG, accepted),
        speakingAudioStagingObjectKey(ORG, accepted),
      ]),
    );
  });
});
