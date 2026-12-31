import { internalError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import {
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import type { SpeakingAudioCleanupCandidate } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import {
  type SpeakingAudioEnvironment,
  isSpeakingAudioContentType,
  isSpeakingAudioObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  SpeakingAudioUploadRepositorySupport,
  requiredEnvironment,
} from './postgres-speaking-audio-upload.repository-support';

interface CleanupRow {
  readonly kind: string;
  readonly candidateId: string;
  readonly assetId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: AihubEnvironment;
  readonly objectKey: string;
  readonly contentType: string | null;
  readonly byteSize: number | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly status: string;
  readonly reservationId: string | null;
  readonly lastCleanedAt: Date | null;
  readonly stagingCleanupPending: boolean | null;
}

function cleanupStatus(
  kind: string,
  status: string,
): SpeakingAudioCleanupCandidate['status'] | undefined {
  if (
    (kind === 'intent' && (status === 'open' || status === 'rejected')) ||
    (kind === 'reservation' &&
      (status === 'active' || status === 'abandoned')) ||
    (kind === 'asset' && status === 'accepted')
  ) {
    return status;
  }
  return undefined;
}

export class PostgresSpeakingAudioCleanupRepository extends SpeakingAudioUploadRepositorySupport {
  async stagingCleanupCandidates(input: {
    readonly limit: number;
  }): Promise<
    readonly {
      readonly assetId: string;
      readonly organizationId: string;
      readonly environment: SpeakingAudioEnvironment;
    }[]
  > {
    const rows = await this.run(async () =>
      queryRawRows<{
        assetId: string;
        organizationId: string;
        environment: AihubEnvironment;
      }>(
        this.client,
        `SELECT id AS "assetId", organization_id AS "organizationId", environment
         FROM speaking_audio_assets
         WHERE staging_cleanup_pending = true
           AND accepted_at <= clock_timestamp() - interval '5 minutes'
         ORDER BY accepted_at, id
         LIMIT $1`,
        [input.limit],
        {
          assetId: 'pg/text@1',
          organizationId: 'pg/text@1',
          environment: 'pg/text@1',
        },
      ),
    );
    return rows.map((row) => ({
      assetId: row.assetId,
      organizationId: row.organizationId,
      environment: requiredEnvironment(row.environment),
    }));
  }

  async stagingCleanupDone(input: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<boolean> {
    const cleared = await this.transaction(
      input.organizationId,
      async (client) =>
        client.orm.public.SpeakingAudioAsset.where({
          id: input.assetId,
          organizationId: input.organizationId,
          environment: input.environment,
          stagingCleanupPending: true,
        }).updateAndCount({ stagingCleanupPending: false }),
    );
    return cleared === 1;
  }

  async markStagingCleanupPending(input: {
    readonly assetId: string;
    readonly organizationId: string;
    readonly environment: SpeakingAudioEnvironment;
  }): Promise<void> {
    await this.transaction(input.organizationId, async (client) =>
      client.orm.public.SpeakingAudioAsset.where({
        id: input.assetId,
        organizationId: input.organizationId,
        environment: input.environment,
      }).updateAndCount({ stagingCleanupPending: true }),
    ).catch(() => undefined);
  }

  async listDurableCleanupCandidates(input: {
    readonly expiredBefore: Date;
    readonly retentionExpiredBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly SpeakingAudioCleanupCandidate[]> {
    const rows = await this.run(async () =>
      queryRawRows<CleanupRow>(
        this.client,
        `WITH candidates AS (
          SELECT 'intent'::text AS kind, id AS candidate_id, id AS asset_id,
                 organization_id, end_user_id, environment, object_key,
                 content_type, byte_size,
                 date_trunc('milliseconds', created_at) AS created_at,
                 expires_at, status, NULL::text AS reservation_id,
                 NULL::timestamptz AS last_cleaned_at,
                 NULL::boolean AS staging_cleanup_pending
          FROM speaking_audio_upload_intents i
          WHERE (status = 'rejected' OR
                 (status = 'open' AND expires_at <= $1))
            AND (cleanup_claim_expires_at IS NULL OR
                 cleanup_claim_expires_at <= clock_timestamp())
            AND NOT EXISTS (
              SELECT 1 FROM speaking_audio_publication_reservations r
              WHERE r.asset_id = i.id AND r.organization_id = i.organization_id
                AND r.status = 'active' AND r.expires_at > clock_timestamp()
            )
            AND NOT EXISTS (
              SELECT 1 FROM speaking_audio_assets a
              WHERE a.id = i.id AND a.object_key = i.object_key
            )
          UNION ALL
          SELECT 'reservation'::text, id, asset_id, organization_id,
                 end_user_id, environment, object_key, NULL::text, NULL::integer,
                 date_trunc('milliseconds', created_at), expires_at,
                 status, id, last_cleaned_at, NULL::boolean
          FROM speaking_audio_publication_reservations r
          WHERE status IN ('active', 'abandoned') AND expires_at <= $1
            AND expires_at <= clock_timestamp()
            AND (last_cleaned_at IS NULL OR last_cleaned_at <= $1)
            AND (cleanup_claim_expires_at IS NULL OR
                 cleanup_claim_expires_at <= clock_timestamp())
            AND NOT EXISTS (
              SELECT 1 FROM speaking_audio_assets a
              WHERE a.id = r.asset_id AND a.object_key = r.object_key
            )
          UNION ALL
          SELECT 'asset'::text, id, id, organization_id, end_user_id,
                 environment, object_key, NULL::text, NULL::integer,
                 date_trunc('milliseconds', accepted_at), retention_expires_at,
                 'accepted'::text, NULL::text, NULL::timestamptz,
                 staging_cleanup_pending
          FROM speaking_audio_assets a
          WHERE retention_expires_at <= $2
            AND (cleanup_claim_expires_at IS NULL OR
                 cleanup_claim_expires_at <= clock_timestamp())
            AND NOT EXISTS (
              SELECT 1 FROM speaking_audio_publication_reservations r
              WHERE r.asset_id = a.id AND r.organization_id = a.organization_id
                AND r.status = 'active' AND r.expires_at > clock_timestamp()
            )
        )
        SELECT kind, candidate_id AS "candidateId", asset_id AS "assetId",
               organization_id AS "organizationId", end_user_id AS "endUserId",
               environment, object_key AS "objectKey", content_type AS "contentType",
               byte_size AS "byteSize", created_at AS "createdAt",
               expires_at AS "expiresAt", status,
               reservation_id AS "reservationId",
               last_cleaned_at AS "lastCleanedAt",
               staging_cleanup_pending AS "stagingCleanupPending"
        FROM candidates
        WHERE ($3::timestamptz IS NULL OR
               (created_at, candidate_id) > ($3, $4::text))
        ORDER BY created_at, candidate_id
        LIMIT $5`,
        [
          input.expiredBefore,
          input.retentionExpiredBefore,
          input.after?.createdAt ?? null,
          input.after?.assetId ?? null,
          input.limit,
        ],
        {
          kind: 'pg/text@1',
          candidateId: 'pg/text@1',
          assetId: 'pg/text@1',
          organizationId: 'pg/text@1',
          endUserId: 'pg/text@1',
          environment: 'pg/text@1',
          objectKey: 'pg/text@1',
          contentType: { codecId: 'pg/text@1', nullable: true },
          byteSize: { codecId: 'pg/int4@1', nullable: true },
          createdAt: 'pg/timestamptz-date@1',
          expiresAt: 'pg/timestamptz-date@1',
          status: 'pg/text@1',
          reservationId: { codecId: 'pg/text@1', nullable: true },
          lastCleanedAt: { codecId: 'pg/timestamptz-date@1', nullable: true },
          stagingCleanupPending: { codecId: 'pg/bool@1', nullable: true },
        },
      ),
    );
    return rows.map((row) => {
      const status = cleanupStatus(row.kind, row.status);
      if (
        (row.kind !== 'intent' &&
          row.kind !== 'asset' &&
          row.kind !== 'reservation') ||
        !isSpeakingAudioObjectKey(row.objectKey) ||
        (row.kind === 'intent' &&
          (row.contentType === null ||
            !isSpeakingAudioContentType(row.contentType) ||
            row.byteSize === null)) ||
        status === undefined ||
        (row.kind === 'asset' && row.stagingCleanupPending === null)
      ) {
        throw storeUnavailable(
          'INTERNAL_ERROR',
          'Speaking Audio store is unavailable',
          false,
          internalError('Speaking Audio cleanup candidate is invalid'),
        );
      }
      return {
        kind: row.kind,
        candidateId: row.candidateId,
        assetId: row.assetId,
        organizationId: row.organizationId,
        endUserId: row.endUserId,
        environment: requiredEnvironment(row.environment),
        objectKey: row.objectKey,
        ...(row.contentType === null ||
        !isSpeakingAudioContentType(row.contentType)
          ? {}
          : { contentType: row.contentType }),
        ...(row.byteSize === null ? {} : { byteSize: row.byteSize }),
        createdAt: row.createdAt,
        expiresAt: row.expiresAt,
        status,
        ...(row.reservationId === null
          ? {}
          : { reservationId: row.reservationId }),
        ...(row.lastCleanedAt === null
          ? {}
          : { lastCleanedAt: row.lastCleanedAt }),
        ...(row.stagingCleanupPending === null
          ? {}
          : { stagingCleanupPending: row.stagingCleanupPending }),
      };
    });
  }

  async claimDurableCleanupCandidate(input: {
    readonly candidate: SpeakingAudioCleanupCandidate;
    readonly orphanBefore: Date;
    readonly claimId: string;
    readonly leaseMs: number;
  }): Promise<boolean> {
    const { candidate } = input;
    return this.transaction(candidate.organizationId, async (client) => {
      if (candidate.kind === 'intent') {
        const claimed = await executeRaw(
          client,
          `UPDATE speaking_audio_upload_intents i
           SET cleanup_claim_id = $8,
               cleanup_claim_expires_at =
                 clock_timestamp() + ($9 * interval '1 millisecond')
           WHERE id = $1 AND organization_id = $2 AND end_user_id = $3
             AND environment = $4 AND object_key = $5 AND status = $6
             AND ((status = 'rejected') OR
                  (status = 'open' AND expires_at <= $7))
             AND (cleanup_claim_expires_at IS NULL OR
                  cleanup_claim_expires_at <= clock_timestamp())
             AND NOT EXISTS (
               SELECT 1 FROM speaking_audio_publication_reservations r
               WHERE r.asset_id = i.id AND r.organization_id = i.organization_id
                 AND r.status = 'active' AND r.expires_at > clock_timestamp()
             )
             AND NOT EXISTS (
               SELECT 1 FROM speaking_audio_assets a
               WHERE a.id = i.id AND a.object_key = i.object_key
             )`,
          [
            candidate.assetId,
            candidate.organizationId,
            candidate.endUserId,
            candidate.environment,
            candidate.objectKey,
            candidate.status,
            input.orphanBefore,
            input.claimId,
            input.leaseMs,
          ],
        );
        return claimed === 1;
      }
      if (candidate.kind === 'asset') {
        const claimed = await executeRaw(
          client,
          `UPDATE speaking_audio_assets a
           SET cleanup_claim_id = $6,
               cleanup_claim_expires_at =
                 clock_timestamp() + ($7 * interval '1 millisecond')
           WHERE id = $1 AND organization_id = $2 AND end_user_id = $3
             AND environment = $4 AND object_key = $5
             AND retention_expires_at <= $8
             AND (cleanup_claim_expires_at IS NULL OR
                  cleanup_claim_expires_at <= clock_timestamp())
             AND NOT EXISTS (
               SELECT 1 FROM speaking_audio_publication_reservations r
               WHERE r.asset_id = a.id AND r.organization_id = a.organization_id
                 AND r.status = 'active' AND r.expires_at > clock_timestamp()
             )`,
          [
            candidate.assetId,
            candidate.organizationId,
            candidate.endUserId,
            candidate.environment,
            candidate.objectKey,
            input.claimId,
            input.leaseMs,
            input.orphanBefore,
          ],
        );
        return claimed === 1;
      }
      const claimed = await executeRaw(
        client,
        `UPDATE speaking_audio_publication_reservations r
         SET status = 'abandoned', cleanup_claim_id = $7,
             cleanup_claim_expires_at =
               clock_timestamp() + ($8 * interval '1 millisecond')
         WHERE id = $1 AND asset_id = $2 AND organization_id = $3
           AND end_user_id = $4 AND environment = $5 AND object_key = $6
           AND status IN ('active', 'abandoned') AND expires_at <= $9
           AND expires_at <= clock_timestamp()
           AND (last_cleaned_at IS NULL OR last_cleaned_at <= $9)
           AND (cleanup_claim_expires_at IS NULL OR
                cleanup_claim_expires_at <= clock_timestamp())
           AND NOT EXISTS (
             SELECT 1 FROM speaking_audio_assets a
             WHERE a.id = r.asset_id AND a.object_key = r.object_key
           )`,
        [
          candidate.reservationId ?? candidate.candidateId,
          candidate.assetId,
          candidate.organizationId,
          candidate.endUserId,
          candidate.environment,
          candidate.objectKey,
          input.claimId,
          input.leaseMs,
          input.orphanBefore,
        ],
      );
      return claimed === 1;
    });
  }

  async removeDurableCleanupCandidate(input: {
    readonly candidate: SpeakingAudioCleanupCandidate;
    readonly expiredBefore: Date;
    readonly claimId: string;
  }): Promise<boolean> {
    const { candidate } = input;
    return this.transaction(candidate.organizationId, async (client) => {
      if (candidate.kind === 'intent') {
        const removed = await executeRaw(
          client,
          `DELETE FROM speaking_audio_upload_intents i
           WHERE id = $1 AND organization_id = $2 AND end_user_id = $3
             AND environment = $4 AND object_key = $5 AND status = $6
             AND cleanup_claim_id = $7
             AND cleanup_claim_expires_at > clock_timestamp()
             AND ((status = 'rejected') OR
                  (status = 'open' AND expires_at <= $8))
             AND NOT EXISTS (
               SELECT 1 FROM speaking_audio_publication_reservations r
               WHERE r.asset_id = i.id AND r.organization_id = i.organization_id
                 AND r.status = 'active' AND r.expires_at > clock_timestamp()
             )
             AND NOT EXISTS (
               SELECT 1 FROM speaking_audio_assets a
               WHERE a.id = i.id AND a.object_key = i.object_key
             )`,
          [
            candidate.assetId,
            candidate.organizationId,
            candidate.endUserId,
            candidate.environment,
            candidate.objectKey,
            candidate.status,
            input.claimId,
            input.expiredBefore,
          ],
        );
        return removed === 1;
      }
      if (candidate.kind === 'asset') {
        const removed = await executeRaw(
          client,
          `DELETE FROM speaking_audio_assets a
           WHERE id = $1 AND organization_id = $2 AND end_user_id = $3
             AND environment = $4 AND object_key = $5
             AND cleanup_claim_id = $6
             AND cleanup_claim_expires_at > clock_timestamp()
             AND retention_expires_at <= $7
             AND NOT EXISTS (
               SELECT 1 FROM speaking_audio_publication_reservations r
               WHERE r.asset_id = a.id AND r.organization_id = a.organization_id
                 AND r.status = 'active' AND r.expires_at > clock_timestamp()
             )`,
          [
            candidate.assetId,
            candidate.organizationId,
            candidate.endUserId,
            candidate.environment,
            candidate.objectKey,
            input.claimId,
            input.expiredBefore,
          ],
        );
        return removed === 1;
      }
      if (candidate.lastCleanedAt !== undefined) {
        const removed = await executeRaw(
          client,
          `DELETE FROM speaking_audio_publication_reservations
           WHERE id = $1 AND asset_id = $2 AND organization_id = $3
             AND end_user_id = $4 AND environment = $5 AND object_key = $6
             AND status = 'abandoned' AND cleanup_claim_id = $7
             AND cleanup_claim_expires_at > clock_timestamp()
             AND expires_at <= $8 AND last_cleaned_at <= $8
             AND NOT EXISTS (
               SELECT 1 FROM speaking_audio_assets a
               WHERE a.id = speaking_audio_publication_reservations.asset_id
                 AND a.object_key = speaking_audio_publication_reservations.object_key
             )`,
          [
            candidate.reservationId ?? candidate.candidateId,
            candidate.assetId,
            candidate.organizationId,
            candidate.endUserId,
            candidate.environment,
            candidate.objectKey,
            input.claimId,
            input.expiredBefore,
          ],
        );
        return removed === 1;
      }
      const released = await executeRaw(
        client,
        `UPDATE speaking_audio_publication_reservations
         SET last_cleaned_at = clock_timestamp(), cleanup_claim_id = NULL,
             cleanup_claim_expires_at = NULL
         WHERE id = $1 AND asset_id = $2 AND organization_id = $3
           AND end_user_id = $4 AND environment = $5 AND object_key = $6
           AND status = 'abandoned' AND cleanup_claim_id = $7
           AND cleanup_claim_expires_at > clock_timestamp()
           AND expires_at <= $8`,
        [
          candidate.reservationId ?? candidate.candidateId,
          candidate.assetId,
          candidate.organizationId,
          candidate.endUserId,
          candidate.environment,
          candidate.objectKey,
          input.claimId,
          input.expiredBefore,
        ],
      );
      return released === 1;
    });
  }
}
