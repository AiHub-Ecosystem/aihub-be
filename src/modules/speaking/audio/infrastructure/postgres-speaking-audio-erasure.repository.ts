import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type {
  SpeakingAudioErasureCandidate,
  SpeakingAudioErasureRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import { SPEAKING_AUDIO_UPLOAD_URL_TTL_SECONDS } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  SpeakingAudioUploadRepositorySupport,
  requiredEnvironment,
} from './postgres-speaking-audio-upload.repository-support';

interface ErasureRow {
  readonly kind: 'intent' | 'asset';
  readonly assetId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: AihubEnvironment;
  readonly objectKey: string;
  readonly status: string;
  readonly expiresAt: Date;
  readonly publicationLeaseExpiresAt: Date | null;
}

export class PostgresSpeakingAudioErasureRepository
  extends SpeakingAudioUploadRepositorySupport
  implements SpeakingAudioErasureRepositoryPort
{
  async erasureCandidates(
    subject: { readonly organizationId: string; readonly endUserId: string },
    limit: number,
  ): Promise<readonly SpeakingAudioErasureCandidate[]> {
    return this.run(async () => {
      const rows = await this.client.$queryRawUnsafe<readonly ErasureRow[]>(
        `WITH candidates AS (
           SELECT 'intent'::text AS kind, i.id AS asset_id,
                  i.organization_id, i.end_user_id, i.environment,
                  i.object_key, i.status, i.expires_at,
                  (SELECT max(r.expires_at)
                   FROM speaking_audio_publication_reservations r
                   WHERE r.asset_id = i.id
                     AND r.organization_id = i.organization_id
                     AND r.status = 'active') AS publication_lease_expires_at,
                  i.created_at
           FROM speaking_audio_upload_intents i
           WHERE i.organization_id = $1 AND i.end_user_id = $2
           UNION ALL
           SELECT 'asset'::text, a.id, a.organization_id, a.end_user_id,
                  a.environment, a.object_key, 'accepted', a.accepted_at,
                  NULL::timestamptz, a.accepted_at
           FROM speaking_audio_assets a
           WHERE a.organization_id = $1 AND a.end_user_id = $2
         )
         SELECT kind, asset_id AS "assetId", organization_id AS "organizationId",
                end_user_id AS "endUserId", environment, object_key AS "objectKey",
                status, expires_at AS "expiresAt",
                publication_lease_expires_at AS "publicationLeaseExpiresAt"
         FROM candidates
         ORDER BY created_at, asset_id
         LIMIT $3`,
        subject.organizationId,
        subject.endUserId,
        limit,
      );
      return rows.map((row) => ({
        ...row,
        environment: requiredEnvironment(row.environment),
        status:
          row.kind === 'asset'
            ? ('accepted' as const)
            : (row.status as 'open' | 'rejected'),
      }));
    });
  }

  async countByEndUser(subject: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    const where = {
      organizationId: subject.organizationId,
      endUserId: subject.endUserId,
    };
    return this.transaction(
      subject.organizationId,
      async (client) =>
        (await client.speakingAudioUploadIntent.count({ where })) +
        (await client.speakingAudioAsset.count({ where })),
    );
  }

  async removeErasedAudio(
    candidate: SpeakingAudioErasureCandidate,
    now: Date,
  ): Promise<boolean> {
    return this.transaction(candidate.organizationId, async (client) => {
      if (candidate.kind === 'asset') {
        const removed = await client.speakingAudioAsset.deleteMany({
          where: {
            id: candidate.assetId,
            organizationId: candidate.organizationId,
            endUserId: candidate.endUserId,
            environment: candidate.environment,
            objectKey: candidate.objectKey,
          },
        });
        return removed.count === 1;
      }
      const rows = await client.$queryRawUnsafe<readonly { id: string }[]>(
        `DELETE FROM speaking_audio_upload_intents i
         WHERE id = $1 AND organization_id = $2 AND end_user_id = $3
           AND environment = $4 AND object_key = $5 AND status = $6
           AND NOT EXISTS (
             SELECT 1 FROM speaking_audio_publication_reservations r
             WHERE r.asset_id = i.id AND r.organization_id = i.organization_id
               AND r.status = 'active' AND r.expires_at > $7
           )
           AND (status <> 'open'
             OR expires_at + ($8 * interval '1 second') <= $7)
         RETURNING id`,
        candidate.assetId,
        candidate.organizationId,
        candidate.endUserId,
        candidate.environment,
        candidate.objectKey,
        candidate.status,
        now,
        SPEAKING_AUDIO_UPLOAD_URL_TTL_SECONDS,
      );
      return rows.length === 1;
    });
  }
}
