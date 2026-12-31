import { AppError, internalError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import {
  type PrismaClient,
  type PrismaTransactionClient,
  organizationTransaction,
} from '@/modules/persistence/persistence.module';

import { CONTROL_PLANE_TRANSACTION_OPTIONS } from '@/modules/persistence/public/prisma-transaction-options';
import { SPEAKING_AUDIO_COMPLETION_TRANSACTION_TIMEOUT_MS } from '@/modules/speaking/audio/application/speaking-audio-completion-timeouts';
import type { SpeakingAudioUploadOwner } from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import {
  type SpeakingAudioAsset,
  type SpeakingAudioEnvironment,
  type SpeakingAudioUploadIntent,
  isSpeakingAudioContentType,
  isSpeakingAudioObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';

export interface SpeakingAudioUploadIntentRow {
  readonly id: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: string;
  readonly objectKey: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly status: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

type SpeakingAudioAssetRow = {
  readonly id: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly environment: string;
  readonly objectKey: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly acceptedAt: Date;
  readonly retentionExpiresAt: Date;
};

export function requiredEnvironment(value: string): SpeakingAudioEnvironment {
  if (value !== 'production' && value !== 'sandbox') {
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Speaking Audio store is unavailable',
      false,
      internalError('Speaking Audio environment is invalid'),
    );
  }
  return value;
}

export function mapIntent(
  row: SpeakingAudioUploadIntentRow | undefined,
): SpeakingAudioUploadIntent | undefined {
  if (row === undefined) return undefined;
  if (
    !isSpeakingAudioContentType(row.contentType) ||
    !isSpeakingAudioObjectKey(row.objectKey) ||
    (row.status !== 'open' && row.status !== 'rejected')
  ) {
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Speaking Audio store is unavailable',
      false,
      internalError('Speaking Audio intent is invalid'),
    );
  }
  return {
    assetId: row.id,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: requiredEnvironment(row.environment),
    objectKey: row.objectKey,
    contentType: row.contentType,
    byteSize: row.byteSize,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    status: row.status,
  };
}

export function mapAsset(
  row: SpeakingAudioAssetRow | undefined,
): SpeakingAudioAsset | undefined {
  if (row === undefined) return undefined;
  if (
    !isSpeakingAudioContentType(row.contentType) ||
    !isSpeakingAudioObjectKey(row.objectKey)
  ) {
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Speaking Audio store is unavailable',
      false,
      internalError('Speaking Audio asset is invalid'),
    );
  }
  return {
    assetId: row.id,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: requiredEnvironment(row.environment),
    objectKey: row.objectKey,
    contentType: row.contentType,
    byteSize: row.byteSize,
    acceptedAt: row.acceptedAt,
    retentionExpiresAt: row.retentionExpiresAt,
  };
}

export function ownerWhere(
  owner: SpeakingAudioUploadOwner,
): Pick<
  SpeakingAudioUploadIntentRow,
  'id' | 'organizationId' | 'endUserId' | 'environment'
> {
  return {
    id: owner.assetId,
    organizationId: owner.organizationId,
    endUserId: owner.endUserId,
    environment: owner.environment,
  };
}

export const LOCK_INTENT_SQL = `
  SELECT
    id,
    organization_id AS "organizationId",
    end_user_id AS "endUserId",
    environment,
    object_key AS "objectKey",
    content_type AS "contentType",
    byte_size AS "byteSize",
    status,
    created_at AS "createdAt",
    expires_at AS "expiresAt"
  FROM speaking_audio_upload_intents
  WHERE id = $1 AND organization_id = $2 AND end_user_id = $3
    AND environment = $4
  FOR UPDATE
`;

export class SpeakingAudioUploadRepositorySupport {
  constructor(protected readonly client: PrismaClient) {}

  protected async findAsset(
    client: Pick<PrismaTransactionClient, 'orm'>,
    owner: SpeakingAudioUploadOwner,
  ): Promise<SpeakingAudioAsset | undefined> {
    return mapAsset(
      (await this.run(async () =>
        client.orm.public.SpeakingAudioAsset.where(ownerWhere(owner)).first(),
      )) ?? undefined,
    );
  }

  protected async transaction<T>(
    organizationId: string,
    run: (client: PrismaTransactionClient) => Promise<T>,
    options: {
      readonly timeout: number;
    } = CONTROL_PLANE_TRANSACTION_OPTIONS,
  ): Promise<T> {
    try {
      return await organizationTransaction(
        this.client,
        organizationId,
        run,
        options,
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw storeUnavailable(
        'INTERNAL_ERROR',
        'Speaking Audio store is unavailable',
        false,
        error,
      );
    }
  }

  protected async completionTransaction<T>(
    organizationId: string,
    run: (client: PrismaTransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.transaction(organizationId, run, {
      ...CONTROL_PLANE_TRANSACTION_OPTIONS,
      timeout: SPEAKING_AUDIO_COMPLETION_TRANSACTION_TIMEOUT_MS,
    });
  }

  protected async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw storeUnavailable(
        'INTERNAL_ERROR',
        'Speaking Audio store is unavailable',
        false,
        error,
      );
    }
  }
}
