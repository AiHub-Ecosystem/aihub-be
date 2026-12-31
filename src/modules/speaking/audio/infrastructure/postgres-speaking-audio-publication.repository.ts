import { randomUUID } from 'node:crypto';
import {
  type PrismaTransactionClient,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

import type {
  SpeakingAudioPublicationReservation,
  SpeakingAudioPublicationResult,
  SpeakingAudioUploadOwner,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import type { SpeakingAudioAsset } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import {
  type SpeakingAudioUploadIntentRow as IntentModel,
  LOCK_INTENT_SQL,
  SpeakingAudioUploadRepositorySupport,
  mapIntent,
  ownerWhere,
} from './postgres-speaking-audio-upload.repository-support';

const INTENT_CODECS = {
  id: 'pg/text@1',
  organizationId: 'pg/text@1',
  endUserId: 'pg/text@1',
  environment: 'pg/text@1',
  objectKey: 'pg/text@1',
  contentType: 'pg/text@1',
  byteSize: 'pg/int4@1',
  status: 'pg/text@1',
  createdAt: 'pg/timestamptz-date@1',
  expiresAt: 'pg/timestamptz-date@1',
} as const;

async function lockIntent(
  client: PrismaTransactionClient,
  owner: SpeakingAudioUploadOwner,
) {
  // arch-check: fixed parameterized intent-lock SQL is owned by support
  return queryRawRows<IntentModel>(
    client,
    LOCK_INTENT_SQL,
    [owner.assetId, owner.organizationId, owner.endUserId, owner.environment],
    INTENT_CODECS,
  );
}

export class PostgresSpeakingAudioPublicationRepository extends SpeakingAudioUploadRepositorySupport {
  async claimRefusal(
    owner: SpeakingAudioUploadOwner,
    reservationId?: string,
  ): Promise<boolean> {
    return this.transaction(owner.organizationId, async (client) => {
      const [intent] = await lockIntent(client, owner);
      if (intent === undefined) return false;
      if (reservationId === undefined) {
        const [live] = await queryRawRows<{ id: string }>(
          client,
          `SELECT id FROM speaking_audio_publication_reservations
           WHERE asset_id = $1 AND organization_id = $2 AND end_user_id = $3
             AND environment = $4 AND status = 'active'
             AND expires_at > clock_timestamp() LIMIT 1`,
          [
            owner.assetId,
            owner.organizationId,
            owner.endUserId,
            owner.environment,
          ],
          { id: 'pg/text@1' },
        );
        if (live !== undefined) return false;
      } else {
        await this.lockReservation(client, owner, reservationId);
        const abandoned = await executeRaw(
          client,
          `UPDATE speaking_audio_publication_reservations
           SET status = 'abandoned'
           WHERE id = $1 AND asset_id = $2 AND organization_id = $3
             AND end_user_id = $4 AND environment = $5 AND status = 'active'
             AND expires_at > clock_timestamp()`,
          [
            reservationId,
            owner.assetId,
            owner.organizationId,
            owner.endUserId,
            owner.environment,
          ],
        );
        if (abandoned !== 1) return false;
      }
      const rejected = await executeRaw(
        client,
        `UPDATE speaking_audio_upload_intents SET status = 'rejected'
         WHERE id = $1 AND organization_id = $2 AND end_user_id = $3
           AND environment = $4 AND (status = 'rejected' OR
             (status = 'open' AND expires_at > clock_timestamp()))`,
        [
          owner.assetId,
          owner.organizationId,
          owner.endUserId,
          owner.environment,
        ],
      );
      return rejected === 1;
    });
  }

  async beginPublication(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly now: Date;
    readonly reservationTtlMs: number;
  }): Promise<
    | SpeakingAudioPublicationReservation
    | 'published'
    | 'in_progress'
    | 'missing'
  > {
    return this.transaction(input.owner.organizationId, async (client) => {
      const [intentRow] = await lockIntent(client, input.owner);
      if (intentRow === undefined) {
        return (await this.findAsset(client, input.owner)) === undefined
          ? 'missing'
          : 'published';
      }
      const intent = mapIntent(intentRow);
      if (
        intent?.status !== 'open' ||
        intent.expiresAt.getTime() <= input.now.getTime()
      ) {
        return 'missing';
      }
      const [unexpired] = await queryRawRows<{ active: boolean }>(
        client,
        `SELECT expires_at > clock_timestamp() AS active
         FROM speaking_audio_upload_intents WHERE id = $1 AND organization_id = $2`,
        [input.owner.assetId, input.owner.organizationId],
        { active: 'pg/bool@1' },
      );
      if (unexpired?.active !== true) return 'missing';

      const [live] = await queryRawRows<{ id: string }>(
        client,
        `SELECT id FROM speaking_audio_publication_reservations
         WHERE asset_id = $1 AND organization_id = $2 AND end_user_id = $3
           AND environment = $4 AND status = 'active'
           AND expires_at > clock_timestamp()
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [
          input.owner.assetId,
          input.owner.organizationId,
          input.owner.endUserId,
          input.owner.environment,
        ],
        { id: 'pg/text@1' },
      );
      if (live !== undefined) return 'in_progress';

      await executeRaw(
        client,
        `UPDATE speaking_audio_publication_reservations
         SET status = 'abandoned'
         WHERE asset_id = $1 AND organization_id = $2 AND end_user_id = $3
           AND environment = $4 AND status = 'active'
           AND expires_at <= clock_timestamp()`,
        [
          input.owner.assetId,
          input.owner.organizationId,
          input.owner.endUserId,
          input.owner.environment,
        ],
      );

      const reservationId = `pub_${randomUUID()}`;
      const objectKey =
        `orgs/${input.owner.organizationId}/speaking/${input.owner.assetId}` +
        `/publication/${reservationId}`;
      await executeRaw(
        client,
        `INSERT INTO speaking_audio_publication_reservations
           (id, asset_id, organization_id, end_user_id, environment,
            object_key, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(),
                 clock_timestamp() + ($7 * interval '1 millisecond'))`,
        [
          reservationId,
          input.owner.assetId,
          input.owner.organizationId,
          input.owner.endUserId,
          input.owner.environment,
          objectKey,
          input.reservationTtlMs,
        ],
      );
      return { reservationId, objectKey };
    });
  }

  async finalizePublication(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly reservationId: string;
    readonly acceptedAt: Date;
    readonly retentionExpiresAt: Date;
  }): Promise<SpeakingAudioPublicationResult | undefined> {
    return this.completionTransaction(
      input.owner.organizationId,
      async (client) => {
        const [intentRow] = await lockIntent(client, input.owner);
        const intent = mapIntent(intentRow);
        if (intent === undefined) {
          const existing = await this.findAsset(client, input.owner);
          return existing === undefined
            ? undefined
            : { asset: existing, created: false };
        }
        if (intent.status !== 'open') return undefined;
        await this.lockReservation(client, input.owner, input.reservationId);
        const [reservation] = await queryRawRows<{ objectKey: string }>(
          client,
          `DELETE FROM speaking_audio_publication_reservations r
           WHERE id = $1 AND asset_id = $2 AND organization_id = $3
             AND end_user_id = $4 AND environment = $5 AND status = 'active'
             AND expires_at > clock_timestamp()
             AND EXISTS (
               SELECT 1 FROM speaking_audio_upload_intents i
               WHERE i.id = $2 AND i.organization_id = $3
                 AND i.status = 'open' AND i.expires_at > clock_timestamp()
             )
           RETURNING object_key AS "objectKey"`,
          [
            input.reservationId,
            input.owner.assetId,
            input.owner.organizationId,
            input.owner.endUserId,
            input.owner.environment,
          ],
          { objectKey: 'pg/text@1' },
        );
        if (reservation === undefined) return undefined;

        const asset: SpeakingAudioAsset = {
          assetId: intent.assetId,
          organizationId: intent.organizationId,
          endUserId: intent.endUserId,
          environment: intent.environment,
          objectKey: reservation.objectKey,
          contentType: intent.contentType,
          byteSize: intent.byteSize,
          acceptedAt: input.acceptedAt,
          retentionExpiresAt: input.retentionExpiresAt,
        };
        await client.orm.public.SpeakingAudioAsset.create({
          id: asset.assetId,
          organizationId: asset.organizationId,
          endUserId: asset.endUserId,
          environment: asset.environment,
          objectKey: asset.objectKey,
          contentType: asset.contentType,
          byteSize: asset.byteSize,
          acceptedAt: asset.acceptedAt,
          retentionExpiresAt: asset.retentionExpiresAt,
        });
        await client.orm.public.SpeakingAudioUploadIntent.where(
          ownerWhere(input.owner),
        ).deleteAndCount();
        return { asset, created: true };
      },
    );
  }

  async releasePublication(input: {
    readonly owner: SpeakingAudioUploadOwner;
    readonly reservationId: string;
  }): Promise<void> {
    await this.transaction(input.owner.organizationId, async (client) =>
      executeRaw(
        client,
        `UPDATE speaking_audio_publication_reservations
         SET status = 'abandoned'
         WHERE id = $1 AND asset_id = $2 AND organization_id = $3
           AND end_user_id = $4 AND environment = $5 AND status = 'active'`,
        [
          input.reservationId,
          input.owner.assetId,
          input.owner.organizationId,
          input.owner.endUserId,
          input.owner.environment,
        ],
      ),
    );
  }

  private async lockReservation(
    client: PrismaTransactionClient,
    owner: SpeakingAudioUploadOwner,
    reservationId: string,
  ): Promise<void> {
    await queryRawRows<{ id: string }>(
      client,
      `SELECT id FROM speaking_audio_publication_reservations
       WHERE id = $1 AND asset_id = $2 AND organization_id = $3
         AND end_user_id = $4 AND environment = $5
       FOR UPDATE`,
      [
        reservationId,
        owner.assetId,
        owner.organizationId,
        owner.endUserId,
        owner.environment,
      ],
      { id: 'pg/text@1' },
    );
  }
}
