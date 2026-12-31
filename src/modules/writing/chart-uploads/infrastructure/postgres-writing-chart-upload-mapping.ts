import { internalError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { WritingChartUpload as WritingChartUploadModel } from '@/modules/persistence/persistence.module';
import type {
  WritingChartErasureCandidate,
  WritingChartUploadOwner,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import {
  type WritingChartAsset,
  type WritingChartUploadIntent,
  isWritingChartContentType,
  isWritingChartEnvironment,
  isWritingChartUploadStatus,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

export function mapIntent(
  row: WritingChartUploadModel,
): WritingChartUploadIntent {
  if (
    !isWritingChartContentType(row.contentType) ||
    !isWritingChartUploadStatus(row.status) ||
    !isWritingChartEnvironment(row.environment)
  ) {
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      internalError('Writing chart upload intent is invalid'),
    );
  }
  return {
    assetId: row.id,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: row.environment,
    stagingKey: row.stagingKey,
    publishedKey: row.publishedKey,
    contentType: row.contentType,
    byteSize: row.byteSize,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    status: row.status,
    publicationUnresolvedAt: row.publicationUnresolvedAt,
  };
}

export function mapAsset(
  row: WritingChartUploadModel,
): WritingChartAsset | undefined {
  if (row.status === 'deleted') return undefined;
  if (
    row.status !== 'published' ||
    !isWritingChartContentType(row.contentType) ||
    (row.environment !== AIHUB_ENVIRONMENT.production &&
      row.environment !== AIHUB_ENVIRONMENT.sandbox) ||
    row.publishedAt === null ||
    row.retentionExpiresAt === null ||
    row.imageUrl === null
  ) {
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      internalError('Writing chart asset is invalid'),
    );
  }
  return {
    ...mapIntent({ ...row, status: 'open' }),
    status: 'published',
    publishedAt: row.publishedAt,
    retentionExpiresAt: row.retentionExpiresAt,
    imageUrl: row.imageUrl,
  };
}

export function mapErasureCandidate(
  row: WritingChartUploadModel,
): WritingChartErasureCandidate {
  if (
    !isWritingChartEnvironment(row.environment) ||
    (row.status !== 'published' && !isWritingChartUploadStatus(row.status))
  )
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      internalError('Writing chart upload is invalid'),
    );
  return {
    assetId: row.id,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: row.environment,
    stagingKey: row.stagingKey,
    publishedKey: row.publishedKey,
    generationKey: row.generationKey,
    status: row.status,
    expiresAt: row.expiresAt,
    publicationStartedAt: row.publicationStartedAt,
  };
}

export function ownerWhere(owner: WritingChartUploadOwner): {
  id: WritingChartUploadOwner['assetId'];
  organizationId: WritingChartUploadOwner['organizationId'];
  endUserId: WritingChartUploadOwner['endUserId'];
  environment: WritingChartUploadOwner['environment'];
} {
  return {
    id: owner.assetId,
    organizationId: owner.organizationId,
    endUserId: owner.endUserId,
    environment: owner.environment,
  };
}

export function advisoryKey(
  owner: Pick<WritingChartUploadOwner, 'organizationId'>,
  action: string,
): string {
  return `${owner.organizationId}:writing-chart:${action}`;
}

/**
 * The lock publication and revocation share (#1206): a revocation requested
 * under it is seen by every later reservation and every later markPublished.
 */
export function writingChartPublicationLockKey(organizationId: string): string {
  return advisoryKey({ organizationId }, 'publications');
}
