import { createRasterImageProcessingAdmission } from '@/common/image/raster-image';
import type { WritingChartErasureCandidate } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';

export const WRITING_CHART_MAX_BYTES = 10 * 1024 * 1024;
export const WRITING_CHART_MAX_PIXELS = 20_000_000;
export const WRITING_CHART_INTENT_TTL_MS = 60 * 60 * 1000;
// Shares the intent TTL's value but is a separate policy: the rolling
// per-Organization limit survives changes to how long an intent stays open.
export const WRITING_CHART_RATE_WINDOW_MS = 60 * 60 * 1000;
export const WRITING_CHART_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
export const WRITING_CHART_RETENTION_MS = 24 * 60 * 60 * 1000;
export const WRITING_CHART_ORG_HOURLY_LIMIT = 5;
// Longer than the completion route's 10-second deadline: a publication that
// began earlier has been aborted and can no longer write the public object, so
// a revocation need not wait for it (#1206).
export const WRITING_CHART_PUBLICATION_LEASE_MS = 30 * 1000;

// An upload URL is signed, or refreshed, only while the intent is open and
// unexpired, so the last one can write the staging object until this long
// after the intent expires.
export const WRITING_CHART_UPLOAD_URL_TTL_SECONDS = 5 * 60;

type WritingChartErasureState = Pick<
  WritingChartErasureCandidate,
  'status' | 'expiresAt' | 'publicationStartedAt'
>;

/**
 * Whether Writing chart erasure must leave this upload for a later call
 * (#1550): an upload URL may still write the staging object, whatever the
 * row's status, and a publisher inside its lease may still write the public
 * object. Erasing either now would orphan an object no sweep can find once the
 * row is gone. A reservation from before 0055 has no start time and is treated
 * as in flight, as beginPublication does.
 */
export function isWritingChartErasurePending(
  upload: WritingChartErasureState,
  now: Date,
): boolean {
  const lastUploadUrlCloses =
    upload.expiresAt.getTime() + WRITING_CHART_UPLOAD_URL_TTL_SECONDS * 1_000;
  if (lastUploadUrlCloses > now.getTime()) return true;
  return (
    upload.status === 'publishing' &&
    (upload.publicationStartedAt === null ||
      upload.publicationStartedAt.getTime() >
        now.getTime() - WRITING_CHART_PUBLICATION_LEASE_MS)
  );
}

/**
 * Whether a publication moved the upload on after erasure read it, so it may
 * have written an object again after erasure deleted them.
 */
export function hasWritingChartErasureStateChanged(
  read: WritingChartErasureState,
  current: WritingChartErasureState,
): boolean {
  return (
    read.status !== current.status ||
    read.publicationStartedAt?.getTime() !==
      current.publicationStartedAt?.getTime()
  );
}

const WRITING_CHART_RASTER_IMAGE_PROCESSING_CAPACITY = 4;
export const reserveWritingChartRasterImageProcessing =
  createRasterImageProcessingAdmission(
    WRITING_CHART_RASTER_IMAGE_PROCESSING_CAPACITY,
  );
