import { ulid } from 'ulid';

import { WRITING_CHART_UPLOAD_URL_TTL_SECONDS } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import {
  writingChartPublishedKey,
  writingChartStagingKey,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';
import { ChartBucket } from './support/chart-bucket';
import { useChartDatabase } from './support/chart-database';

// Writing chart erasure (#1550) removes one Organization and End-User ID
// pair's chart uploads: objects first, then the row. The repository is real;
// object storage is the in-memory bucket. Rows are inserted directly so each
// spec controls status and timestamps without driving the upload flow.

const ORGANIZATION_ID = 'org_chart_erasure';
const OTHER_ORGANIZATION_ID = 'org_chart_erasure_other';
const END_USER_ID = 'learner-erasure';
const NOW = new Date('2026-11-30T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const URL_TTL_MS = WRITING_CHART_UPLOAD_URL_TTL_SECONDS * 1_000;

const database = useChartDatabase();

beforeEach(async () => {
  await database().pool.query(
    'DELETE FROM writing_chart_uploads WHERE organization_id = ANY($1)',
    [[ORGANIZATION_ID, OTHER_ORGANIZATION_ID]],
  );
});

interface StoredUpload {
  readonly assetId: string;
  readonly stagingKey: string;
  readonly publishedKey: string;
}

/** Inserts an upload row and adds its objects to the bucket. */
async function storeUpload(
  bucket: ChartBucket,
  input: {
    readonly organizationId?: string;
    readonly endUserId?: string;
    readonly environment?: 'production' | 'sandbox';
    readonly status: 'open' | 'rejected' | 'publishing' | 'published';
    readonly expiresAt?: Date;
    readonly publicationStartedAt?: Date | null;
  },
): Promise<StoredUpload> {
  const assetId = `chart_${ulid(NOW.getTime() - 2 * HOUR_MS)}`;
  const stagingKey = writingChartStagingKey(assetId);
  const publishedKey = writingChartPublishedKey(assetId);
  const published = input.status === 'published';
  await database().pool.query(
    `INSERT INTO writing_chart_uploads (
       id, organization_id, end_user_id, environment, staging_key,
       published_key, content_type, byte_size, status, image_url, created_at,
       expires_at, published_at, retention_expires_at, publication_started_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 'image/png', 1, $7, $8, $9, $10, $11, $12, $13)`,
    [
      assetId,
      input.organizationId ?? ORGANIZATION_ID,
      input.endUserId ?? END_USER_ID,
      input.environment ?? 'production',
      stagingKey,
      publishedKey,
      input.status,
      published ? `https://s3.wispace.app/charts/${publishedKey}` : null,
      new Date(NOW.getTime() - 2 * HOUR_MS),
      input.expiresAt ?? new Date(NOW.getTime() - HOUR_MS),
      published ? new Date(NOW.getTime() - HOUR_MS) : null,
      published ? new Date(NOW.getTime() + HOUR_MS) : null,
      input.publicationStartedAt ?? null,
    ],
  );
  bucket.staged.add(stagingKey);
  if (published) bucket.published.add(publishedKey);
  return { assetId, stagingKey, publishedKey };
}

async function rowExists(assetId: string): Promise<boolean> {
  const { rowCount } = await database().pool.query(
    'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
    [assetId],
  );
  return rowCount === 1;
}

function objectsExist(bucket: ChartBucket, upload: StoredUpload): boolean {
  return (
    bucket.staged.has(upload.stagingKey) ||
    bucket.published.has(upload.publishedKey)
  );
}

function erasure(bucket: ChartBucket, now: Date = NOW) {
  return new EraseWritingChartUploads(
    database().repository,
    bucket.storage(),
    async () => now,
  );
}

describe('Writing chart erasure', () => {
  it('erases one bounded batch at a time', async () => {
    const bucket = new ChartBucket();
    const uploads = [
      await storeUpload(bucket, { status: 'published' }),
      await storeUpload(bucket, { status: 'published' }),
      await storeUpload(bucket, { status: 'published' }),
    ];
    const subject = { organizationId: ORGANIZATION_ID, endUserId: END_USER_ID };

    await expect(erasure(bucket).execute(subject, 2)).resolves.toEqual({
      erased: 2,
      pending: 0,
    });
    const remaining = await Promise.all(
      uploads.map((upload) => rowExists(upload.assetId)),
    );
    expect(remaining.filter(Boolean)).toHaveLength(1);
    await expect(erasure(bucket).execute(subject, 2)).resolves.toEqual({
      erased: 1,
      pending: 0,
    });
  });

  it('erases every upload of the pair in both environment values and leaves every other pair alone', async () => {
    const bucket = new ChartBucket();
    const targets = [
      await storeUpload(bucket, { status: 'published' }),
      await storeUpload(bucket, { status: 'open', environment: 'sandbox' }),
    ];
    const survivors = [
      await storeUpload(bucket, {
        status: 'published',
        organizationId: OTHER_ORGANIZATION_ID,
      }),
      await storeUpload(bucket, {
        status: 'published',
        endUserId: 'learner-other',
      }),
      await storeUpload(bucket, {
        status: 'published',
        endUserId: 'Learner-Erasure',
      }),
    ];

    const result = await erasure(bucket).execute(
      {
        organizationId: ORGANIZATION_ID,
        endUserId: END_USER_ID,
      },
      500,
    );

    expect(result).toEqual({ erased: 2, pending: 0 });
    for (const upload of targets) {
      expect(await rowExists(upload.assetId)).toBe(false);
      expect(objectsExist(bucket, upload)).toBe(false);
    }
    for (const upload of survivors) {
      expect(await rowExists(upload.assetId)).toBe(true);
      expect(bucket.staged.has(upload.stagingKey)).toBe(true);
      expect(bucket.published.has(upload.publishedKey)).toBe(true);
    }
  });

  it('keeps an upload whose object storage could not delete, erases it on retry, then reports nothing left', async () => {
    const bucket = new ChartBucket();
    const stuck = await storeUpload(bucket, { status: 'published' });
    bucket.failingDeletes.add(stuck.publishedKey);
    const subject = { organizationId: ORGANIZATION_ID, endUserId: END_USER_ID };

    await expect(erasure(bucket).execute(subject, 500)).resolves.toEqual({
      erased: 0,
      pending: 1,
    });
    expect(await rowExists(stuck.assetId)).toBe(true);
    expect(bucket.published.has(stuck.publishedKey)).toBe(true);

    bucket.failingDeletes.clear();
    await expect(erasure(bucket).execute(subject, 500)).resolves.toEqual({
      erased: 1,
      pending: 0,
    });
    expect(await rowExists(stuck.assetId)).toBe(false);
    expect(objectsExist(bucket, stuck)).toBe(false);

    await expect(erasure(bucket).execute(subject, 500)).resolves.toEqual({
      erased: 0,
      pending: 0,
    });
  });

  it('leaves a publication inside its lease and uploads whose last upload URL can still write, then erases them once neither can', async () => {
    const bucket = new ChartBucket();
    const urlClosed = new Date(NOW.getTime() - URL_TTL_MS - 60_000);
    // The intents expired a minute ago; their last upload URL lives 4 more.
    const urlOpen = new Date(NOW.getTime() - 60_000);
    const publishing = await storeUpload(bucket, {
      status: 'publishing',
      expiresAt: urlClosed,
      publicationStartedAt: new Date(NOW.getTime() - 10_000),
    });
    bucket.published.add(publishing.publishedKey);
    const open = await storeUpload(bucket, {
      status: 'open',
      expiresAt: urlOpen,
    });
    const published = await storeUpload(bucket, {
      status: 'published',
      expiresAt: urlOpen,
    });
    const uploads = [publishing, open, published];
    const subject = { organizationId: ORGANIZATION_ID, endUserId: END_USER_ID };

    await expect(erasure(bucket).execute(subject, 500)).resolves.toEqual({
      erased: 0,
      pending: 3,
    });
    for (const upload of uploads) {
      expect(await rowExists(upload.assetId)).toBe(true);
      expect(bucket.staged.has(upload.stagingKey)).toBe(true);
    }
    expect(bucket.published.has(publishing.publishedKey)).toBe(true);

    const pastLeaseAndUrl = new Date(urlOpen.getTime() + URL_TTL_MS + 1);
    await expect(
      erasure(bucket, pastLeaseAndUrl).execute(subject, 500),
    ).resolves.toEqual({ erased: 3, pending: 0 });
    for (const upload of uploads) {
      expect(await rowExists(upload.assetId)).toBe(false);
      expect(objectsExist(bucket, upload)).toBe(false);
    }
  });

  it('keeps the row when a late publisher finishes while its objects are being deleted', async () => {
    const bucket = new ChartBucket();
    const startedAt = new Date(NOW.getTime() - 60_000);
    const stale = await storeUpload(bucket, {
      status: 'publishing',
      expiresAt: new Date(NOW.getTime() - URL_TTL_MS - 60_000),
      publicationStartedAt: startedAt,
    });
    const owner = {
      assetId: stale.assetId,
      organizationId: ORGANIZATION_ID,
      endUserId: END_USER_ID,
      environment: 'production' as const,
    };
    const storage = bucket.storage();
    const racing = {
      ...storage,
      deletePublishedObject: async (
        input: Parameters<typeof storage.deletePublishedObject>[0],
      ) => {
        await storage.deletePublishedObject(input);
        // A publisher past its lease writes the public object anyway and
        // marks its reservation published.
        bucket.published.add(stale.publishedKey);
        await expect(
          database().repository.markPublished({
            owner,
            now: NOW,
            publicationStartedAt: startedAt,
            imageUrl: `https://s3.wispace.app/charts/${stale.publishedKey}`,
          }),
        ).resolves.toMatchObject({ status: 'published' });
      },
    };

    await expect(
      new EraseWritingChartUploads(
        database().repository,
        racing,
        async () => NOW,
      ).execute(
        {
          organizationId: ORGANIZATION_ID,
          endUserId: END_USER_ID,
        },
        500,
      ),
    ).resolves.toEqual({ erased: 0, pending: 1 });
    // The row survives, so a later call still finds the rewritten object.
    expect(await rowExists(stale.assetId)).toBe(true);
    expect(bucket.published.has(stale.publishedKey)).toBe(true);
  });
});
