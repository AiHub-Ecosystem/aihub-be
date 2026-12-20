import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import {
  UploadSessionService,
  UploadSessionSweep,
} from '@/modules/uploads/public';
import { WritingChartCleanupSource } from '@/modules/writing/chart-uploads/application/lifecycle/writing-chart-upload.cleanup';
import { WritingChartUploadSweep } from '@/modules/writing/chart-uploads/application/lifecycle/writing-chart-upload.sweep';
import {
  writingChartUploadSessionPolicy,
  writingChartUploadVerification,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload-session.policy';
import { WRITING_CHART_ORPHAN_GRACE_MS } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import type { WritingChartUploadOwner } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import { WritingChartUploadService } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.service';
import type {
  WritingChartAsset,
  WritingChartContentType,
  WritingChartEnvironment,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';
import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import { CHART_PNG, ChartBucket } from './support/chart-bucket';

// The sweep deletes the public object of every upload it removes, whatever the
// row said (#921). The repository, service, and sweep are real; only object
// storage is a double. The sweep runs at a later `now` so the rows are expired
// without touching the database clock.

const ORGANIZATION_ID = 'org_chart_sweep';
const END_USER_ID = 'learner-sweep';
const PAST_THE_GRACE_PERIOD_MS = 3 * 24 * 60 * 60 * 1000;

let pool: Pool;
let client: ReturnType<typeof createFixturePrismaClient>;
let repository: PostgresWritingChartUploadRepository;

beforeAll(() => {
  pool = createTestPool();
  client = createFixturePrismaClient(testDatabaseUrl());
  repository = new PostgresWritingChartUploadRepository(client);
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

function context() {
  return createRequestContext({
    requestId: `req_${ulid()}`,
    receivedAt: new Date(),
    deadlineMs: 10_000,
    organizationId: ORGANIZATION_ID,
    environment: 'production',
    userId: END_USER_ID,
    scopes: ['writing:grade'],
  });
}

/** An open upload whose private object is staged in the bucket. */
async function openUpload(bucket: ChartBucket) {
  const service = new WritingChartUploadService(
    new UploadSessionService<
      WritingChartContentType,
      WritingChartEnvironment,
      WritingChartAsset
    >(
      repository,
      bucket.storage(),
      writingChartUploadSessionPolicy(),
      (now) => `chart_${ulid(now.getTime())}`,
      undefined,
      writingChartUploadVerification(),
    ),
  );
  const { assetId } = await service.create({
    context: context(),
    contentType: 'image/png',
    byteSize: CHART_PNG.length,
  });
  const stagingKey = `writing-charts/${assetId}/staging`;
  bucket.staged.add(stagingKey);
  const owner: WritingChartUploadOwner = {
    assetId,
    organizationId: ORGANIZATION_ID,
    endUserId: END_USER_ID,
    environment: 'production',
  };
  return {
    service,
    owner,
    assetId,
    stagingKey,
    publishedKey: `writing-charts/${assetId}/published`,
  };
}

async function uploadStatus(assetId: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ status: string }>(
    'SELECT status FROM writing_chart_uploads WHERE id = $1',
    [assetId],
  );
  return rows[0]?.status;
}

function sweepAt(bucket: ChartBucket, now: Date) {
  const storage = bucket.storage();
  return new WritingChartUploadSweep(
    new UploadSessionSweep(new WritingChartCleanupSource(repository), storage, {
      orphanGraceMs: WRITING_CHART_ORPHAN_GRACE_MS,
    }),
  ).run({ dryRun: false, now });
}

describe('Writing chart upload sweep', () => {
  beforeEach(async () => {
    await pool.query(
      'DELETE FROM writing_chart_uploads WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
  });

  it('deletes the published object of an expired publishing row', async () => {
    const bucket = new ChartBucket();
    const { owner, assetId, stagingKey } = await openUpload(bucket);
    // The process stopped after the object was written and before it was marked.
    const reservation = await repository.beginPublication({
      owner,
      now: new Date(),
    });
    if (typeof reservation !== 'object')
      throw new Error('expected a reservation');
    bucket.published.add(reservation.generationKey);
    expect(await uploadStatus(assetId)).toBe('publishing');

    await sweepAt(bucket, new Date(Date.now() + PAST_THE_GRACE_PERIOD_MS));

    expect(bucket.published.has(reservation.generationKey)).toBe(false);
    expect(bucket.staged.has(stagingKey)).toBe(false);
    expect(await uploadStatus(assetId)).toBeUndefined();
  });

  it('deletes the published object of an expired row returned to open after a lost acknowledgement', async () => {
    const bucket = new ChartBucket();
    const { service, assetId, stagingKey } = await openUpload(bucket);
    bucket.loseNextAck = true;
    await expect(
      service.complete({ context: context(), assetId }),
    ).rejects.toThrow('connection reset after the write');
    const attempted = [...bucket.published];
    expect(attempted).toHaveLength(1);
    expect(await uploadStatus(assetId)).toBe('open');

    await sweepAt(bucket, new Date(Date.now() + PAST_THE_GRACE_PERIOD_MS));

    for (const key of attempted) expect(bucket.published.has(key)).toBe(false);
    expect(bucket.staged.has(stagingKey)).toBe(false);
    expect(await uploadStatus(assetId)).toBeUndefined();
  });

  it('leaves a row that has not expired, and its published object, alone', async () => {
    const bucket = new ChartBucket();
    const { service, assetId, stagingKey } = await openUpload(bucket);
    bucket.loseNextAck = true;
    await expect(
      service.complete({ context: context(), assetId }),
    ).rejects.toThrow('connection reset after the write');

    await sweepAt(bucket, new Date());

    expect(bucket.published.size).toBe(1);
    expect(bucket.staged.has(stagingKey)).toBe(true);
    expect(await uploadStatus(assetId)).toBe('open');
  });

  it('removes a leftover generation object of a row it deletes', async () => {
    const bucket = new ChartBucket();
    const { service, assetId } = await openUpload(bucket);
    await expect(
      service.complete({ context: context(), assetId }),
    ).resolves.toMatchObject({ status: 'published' });
    // The process died after the public copy and before removing the
    // attempt's own object; only the public key is still on the row (#1206).
    const orphan = `writing-charts/${assetId}/published/orphan-attempt`;
    bucket.published.add(orphan);
    await pool.query(
      `UPDATE writing_chart_uploads
       SET retention_expires_at = now() - interval '1 day'
       WHERE id = $1`,
      [assetId],
    );

    await sweepAt(bucket, new Date());

    expect(bucket.published.size).toBe(0);
    expect(await uploadStatus(assetId)).toBeUndefined();
  });

  it('keeps the row of an object storage could not delete mid-run, and deletes it on the next run', async () => {
    const bucket = new ChartBucket();
    const uploads = [
      await openUpload(bucket),
      await openUpload(bucket),
      await openUpload(bucket),
    ];
    const [, stuck] = uploads;
    if (stuck === undefined) throw new Error('expected three uploads');
    bucket.failingDeletes.add(stuck.stagingKey);
    const later = new Date(Date.now() + PAST_THE_GRACE_PERIOD_MS);

    const failedRun = await sweepAt(bucket, later);

    // The failure stops neither the run nor the other deletions.
    expect(failedRun).toMatchObject({ eligible: 3, deleted: 2, failed: 1 });
    expect(await uploadStatus(stuck.assetId)).toBe('open');
    expect(bucket.staged.has(stuck.stagingKey)).toBe(true);

    bucket.failingDeletes.clear();
    const retry = await sweepAt(bucket, later);

    expect(retry).toMatchObject({ eligible: 1, deleted: 1, failed: 0 });
    expect(await uploadStatus(stuck.assetId)).toBeUndefined();
    expect(bucket.staged.has(stuck.stagingKey)).toBe(false);
  });

  it('cannot delete a cleanup row through a candidate from another Organization', async () => {
    const bucket = new ChartBucket();
    const { assetId } = await openUpload(bucket);
    const later = new Date(Date.now() + PAST_THE_GRACE_PERIOD_MS);
    const [candidate] = await repository.cleanupCandidates({
      now: later,
      orphanBefore: later,
      limit: 1,
    });
    if (candidate === undefined) throw new Error('expected a candidate');

    await expect(
      repository.removeCleanupCandidate({
        ...candidate,
        organizationId: 'org_someone_else',
      }),
    ).resolves.toBe(false);
    expect(await uploadStatus(assetId)).toBe('open');

    await expect(repository.removeCleanupCandidate(candidate)).resolves.toBe(
      true,
    );
    expect(await uploadStatus(assetId)).toBeUndefined();
  });
});
