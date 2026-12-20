import { ulid } from 'ulid';

import type { WritingChartUploadStoragePort } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import {
  writingChartPublishedKey,
  writingChartStagingKey,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

export interface ChartUploadSeed {
  readonly organizationId?: string;
  readonly endUserId?: string;
  readonly environment?: 'production' | 'sandbox';
  readonly status: 'open' | 'rejected' | 'publishing' | 'published';
  readonly expiresAt?: Date;
  readonly publicationStartedAt?: Date | null;
}

export interface StoredChartUpload {
  readonly assetId: string;
  readonly stagingKey: string;
  readonly publishedKey: string;
}

export const CHART_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC',
  'base64',
);
export const BUCKET = 'aihub-writing-charts';

/**
 * Inserts one chart upload row directly, so a spec controls status and
 * timestamps without driving the upload flow, and returns its keys.
 */
export async function storeChartUpload(
  pool: {
    query(text: string, values: readonly unknown[]): Promise<unknown>;
  },
  input: ChartUploadSeed,
  now: Date,
): Promise<StoredChartUpload> {
  const assetId = `chart_${ulid(now.getTime() - 2 * 60 * 60_000)}`;
  const stagingKey = writingChartStagingKey(assetId);
  const publishedKey = writingChartPublishedKey(assetId);
  const published = input.status === 'published';
  await pool.query(
    `INSERT INTO writing_chart_uploads (
       id, organization_id, end_user_id, environment, staging_key,
       published_key, content_type, byte_size, status, image_url, created_at,
       expires_at, published_at, retention_expires_at, publication_started_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 'image/png', 1, $7, $8, $9, $10, $11, $12, $13)`,
    [
      assetId,
      input.organizationId ?? 'org_chart_seed',
      input.endUserId ?? 'learner-seed',
      input.environment ?? 'production',
      stagingKey,
      publishedKey,
      input.status,
      published ? `https://s3.wispace.app/charts/${publishedKey}` : null,
      new Date(now.getTime() - 2 * 60 * 60_000),
      input.expiresAt ?? new Date(now.getTime() - 60 * 60_000),
      published ? new Date(now.getTime() - 60 * 60_000) : null,
      published ? new Date(now.getTime() + 60 * 60_000) : null,
      input.publicationStartedAt ?? null,
    ],
  );
  return { assetId, stagingKey, publishedKey };
}

/** An in-memory object store the Writing chart service publishes to. */
export class ChartBucket {
  readonly published = new Set<string>();
  /** Private staging keys; a spec adds the one a customer upload would write. */
  readonly staged = new Set<string>();
  publishes = 0;
  /** Writes the object, then loses the acknowledgement. */
  loseNextAck = false;
  /** Keys whose deletion fails, like a store that refuses or times out. */
  readonly failingDeletes = new Set<string>();
  /** Holds the next public write until released. */
  gate: Promise<void> | undefined;
  /**
   * Models an origin write whose client promise rejects while the write is
   * still pending: the object appears only when this resolves, after the
   * caller already saw the rejection (audit v29, #1206).
   */
  holdOriginWrite: Promise<void> | undefined;
  rejectClientWrite = false;
  originWriteSettled: Promise<void> = Promise.resolve();
  private reportPublishStarted: (() => void) | undefined;
  readonly publishStarted = new Promise<void>((resolve) => {
    this.reportPublishStarted = resolve;
  });

  storage(): WritingChartUploadStoragePort {
    return {
      createUploadUrl: async () => ({
        url: 'https://storage.test/upload',
        fields: {},
        expiresAt: new Date(Date.now() + 300_000),
      }),
      inspectObject: async () => ({
        contentType: 'image/png',
        byteSize: CHART_PNG.length,
        bytes: new Uint8Array(CHART_PNG),
      }),
      publishObject: async (input) => {
        this.reportPublishStarted?.();
        await this.gate;
        if (this.holdOriginWrite !== undefined) {
          const origin = this.holdOriginWrite;
          this.originWriteSettled = origin.then(() => {
            this.publishes += 1;
            this.published.add(input.publishedKey);
            return undefined;
          });
          if (this.rejectClientWrite) {
            throw new Error('connection reset after the write');
          }
          await origin;
          return;
        }
        this.publishes += 1;
        this.published.add(input.publishedKey);
        if (this.loseNextAck) {
          this.loseNextAck = false;
          throw new Error('connection reset after the write');
        }
      },
      promoteObject: async (input) => {
        if (this.published.has(input.sourceKey)) {
          this.published.add(input.publishedKey);
        }
      },
      publicUrl: (input) =>
        `https://s3.wispace.app/${BUCKET}/${input.publishedKey}`,
      deleteStagingObject: async (input) => {
        if (this.failingDeletes.has(input.stagingKey)) {
          throw new Error('object storage request timed out');
        }
        this.staged.delete(input.stagingKey);
      },
      deletePublishedObject: async (input) => {
        if (this.failingDeletes.has(input.publishedKey)) {
          throw new Error('object storage request timed out');
        }
        this.published.delete(input.publishedKey);
      },
      listPublishedKeysUnder: async (input) =>
        [...this.published].filter((key) => key.startsWith(input.prefix)),
    };
  }
}
