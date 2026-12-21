import { ulid } from 'ulid';

import type { S3Client } from '@aws-sdk/client-s3';

import {
  endUserErasureStepExecutors,
  reportedErasureStep,
} from '@/modules/privacy/application/end-user-erasure-step-executors';
import type { StepClaim } from '@/modules/privacy/application/end-user-erasure.port';
import { RunEndUserErasureSweep } from '@/modules/privacy/application/run-end-user-erasure-sweep';
import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import { PostgresSpeakingAudioErasureRepository } from '@/modules/speaking/audio/infrastructure/postgres-speaking-audio-erasure.repository';
import { S3SpeakingAudioAssetStorage } from '@/modules/speaking/audio/infrastructure/s3-speaking-audio-asset.storage';
import { EraseSpeakingAudio } from '@/modules/speaking/public/speaking-audio-upload-sweep';
import { PostgresWritingChartUploadRepository } from '@/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-upload.repository';
import { S3WritingChartUploadStorage } from '@/modules/writing/chart-uploads/infrastructure/s3-writing-chart-upload.storage';
import { EraseWritingChartUploads } from '@/modules/writing/public/chart-uploads';

import { erasureStepFixture } from '../../support/privacy/end-user-erasure-step-fixture';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';
import {
  OBJECT_STORE_BUCKETS,
  deleteObjectIfPresent,
  describeWithObjectStore,
  ensureBuckets,
  objectExists,
  objectStoreClient,
  objectStoreClientAt,
  objectStoreTarget,
  putObject,
} from '../shared/object-store';
import { storeChartUpload } from './support/chart-database';

// #2259: the chart and audio erasure steps against a real S3-compatible
// store, not the in-memory bucket. Runs in the database lane with
// OBJECT_STORE_TEST_ENDPOINT set (docs/agents/verification.md).

const ORG = 'org_real_object_erasure';
const OTHER_ORG = 'org_real_object_erasure_other';
const USER = 'learner-real-object';
const OTHER_USER = 'learner-real-object-other';
const SUBJECT = { organizationId: ORG, endUserId: USER };
const NOW = new Date('2026-12-15T12:00:00Z');
/** The chart storage of each tier, shared by every client in this spec. */
const CHART_STORAGE = {
  environment: 'production',
  stagingBucket: OBJECT_STORE_BUCKETS.chartStaging,
  publicBucket: OBJECT_STORE_BUCKETS.chartPublic,
  publicBaseUrl: 'https://s3.wispace.app',
} as const;
const SANDBOX_CHART_STORAGE = {
  ...CHART_STORAGE,
  environment: 'sandbox',
  // The Sandbox storage accepts only the Sandbox tier's own buckets.
  stagingBucket: OBJECT_STORE_BUCKETS.sandboxChartStaging,
  publicBucket: OBJECT_STORE_BUCKETS.sandboxChartPublic,
} as const;
/** The Speaking audio storage both tiers share. */
const AUDIO_STORAGE = {
  productionBucket: OBJECT_STORE_BUCKETS.audioProduction,
  sandboxBucket: OBJECT_STORE_BUCKETS.audioSandbox,
} as const;

/** Objects the spec wrote, removed after each test so reruns start clean. */
const writtenObjects: { bucket: string; key: string }[] = [];

describeWithObjectStore('erasure steps against a real object store', () => {
  const pool = createTestPool();
  const client = createFixturePrismaClient(testDatabaseUrl());
  const audioRepository = new PostgresSpeakingAudioErasureRepository(client);
  const store = new PostgresEndUserErasureRepository(client);
  // A skipped suite still runs its describe body, so the store client and the
  // adapters it configures are built only when the suite runs.
  let s3: S3Client;
  let chartStorage: S3WritingChartUploadStorage;
  let sandboxChartStorage: S3WritingChartUploadStorage;
  let audioStorage: S3SpeakingAudioAssetStorage;

  /**
   * The workflow's step executors over a chosen storage. The real store is
   * the default; a test passes an adapter aimed at a closed port to model an
   * unavailable store without faking an adapter.
   */
  function executorsFor(
    storage: {
      readonly chart: S3WritingChartUploadStorage;
      readonly audio: S3SpeakingAudioAssetStorage;
      readonly audioRepository: PostgresSpeakingAudioErasureRepository;
    } = { chart: chartStorage, audio: audioStorage, audioRepository },
  ) {
    const chart = new EraseWritingChartUploads(
      new PostgresWritingChartUploadRepository(client),
      storage.chart,
      async () => NOW,
    );
    const audio = new EraseSpeakingAudio(
      storage.audioRepository,
      storage.audio,
      async () => NOW,
    );
    return endUserErasureStepExecutors(
      erasureStepFixture({
        writingChartUploads: reportedErasureStep(
          async (subject, limit) => await chart.execute(subject, limit),
        ),
        speakingAudio: reportedErasureStep(
          async (subject, limit) => await audio.execute(subject, limit),
        ),
        // The real clock: drain compares the fence age with the route
        // deadline, and the fixture's fixed date predates this spec's fence.
        databaseNow: async () => new Date(),
      }),
      { batchSize: 10 },
    );
  }

  /** A claim handed straight to one executor, for a step-level assertion. */
  function claim(name: ErasureStepName): StepClaim {
    return {
      operationId,
      environment: 'production',
      stepName: name,
      claimToken: '1',
      subject: SUBJECT,
      fenceStartedAt: new Date(NOW.getTime() - 600_000),
      cursor: undefined,
      attempts: 1,
    };
  }

  /** The subject's workflow, started again before each test. */
  let operationId: string;

  async function stepRows() {
    const status = await store.status(SUBJECT);
    return (
      status?.steps.map((step) => ({
        stepName: step.stepName,
        status: step.status,
        attempts: step.attempts,
        lastErrorCode: step.lastErrorCode,
        evidence: step.evidence,
      })) ?? []
    );
  }

  function stepRow(steps: Awaited<ReturnType<typeof stepRows>>, name: string) {
    const row = steps.find((step) => step.stepName === name);
    if (row === undefined) throw new Error(`missing step ${name}`);
    return row;
  }

  beforeAll(async () => {
    s3 = objectStoreClient();
    chartStorage = new S3WritingChartUploadStorage(s3, CHART_STORAGE);
    sandboxChartStorage = new S3WritingChartUploadStorage(
      s3,
      SANDBOX_CHART_STORAGE,
    );
    audioStorage = new S3SpeakingAudioAssetStorage(s3, AUDIO_STORAGE);
    await ensureBuckets(s3, Object.values(OBJECT_STORE_BUCKETS));
    for (const id of [ORG, OTHER_ORG]) {
      await pool.query(
        `INSERT INTO organizations (id, name, status) VALUES ($1, $1, 'active')
         ON CONFLICT DO NOTHING`,
        [id],
      );
    }
  });

  beforeEach(async () => {
    await pool.query(
      'DELETE FROM writing_chart_uploads WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM speaking_audio_assets WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM speaking_audio_upload_intents WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      `DELETE FROM end_user_erasure_steps
       WHERE operation_id IN (
         SELECT operation_id FROM end_user_erasure_workflows
         WHERE organization_id = ANY($1)
       )`,
      [[ORG, OTHER_ORG]],
    );
    await pool.query(
      'DELETE FROM end_user_erasure_workflows WHERE organization_id = ANY($1)',
      [[ORG, OTHER_ORG]],
    );
    operationId = (
      await store.start({
        ...SUBJECT,
        reason: 'object-store-proof',
        requestedBy: 'operator',
      })
    ).operationId;
    // No request is in flight in a spec, so the drain fence is already past
    // the longest route deadline and drain can complete immediately.
    await pool.query(
      `UPDATE end_user_erasure_workflows
       SET fence_started_at = now() - interval '10 minutes'
       WHERE operation_id = $1`,
      [operationId],
    );
  });

  afterEach(async () => {
    for (const { bucket, key } of writtenObjects.splice(0)) {
      await deleteObjectIfPresent(s3, bucket, key);
    }
  });

  afterAll(async () => {
    await chartStorage.close();
    await audioStorage.close();
    s3.destroy();
    await client.close();
    await pool.end();
  });

  /** A published chart row with its staging and public objects on the store. */
  async function chartUpload(
    organizationId = ORG,
    endUserId = USER,
    environment: 'production' | 'sandbox' = 'production',
  ): Promise<{ assetId: string; stagingKey: string; publishedKey: string }> {
    const upload = await storeChartUpload(
      pool,
      {
        organizationId,
        endUserId,
        environment,
        status: 'published',
        // Well past the last upload URL, so erasure does not wait on it.
        expiresAt: new Date(NOW.getTime() - 60 * 60_000),
      },
      NOW,
    );
    const { staging, public: publicBucket } = chartBuckets(environment);
    await putObject(s3, staging, upload.stagingKey, 'staging');
    await putObject(s3, publicBucket, upload.publishedKey, 'published');
    writtenObjects.push(
      { bucket: staging, key: upload.stagingKey },
      { bucket: publicBucket, key: upload.publishedKey },
    );
    return upload;
  }

  function chartBuckets(environment: 'production' | 'sandbox'): {
    staging: string;
    public: string;
  } {
    return environment === 'sandbox'
      ? {
          staging: OBJECT_STORE_BUCKETS.sandboxChartStaging,
          public: OBJECT_STORE_BUCKETS.sandboxChartPublic,
        }
      : {
          staging: OBJECT_STORE_BUCKETS.chartStaging,
          public: OBJECT_STORE_BUCKETS.chartPublic,
        };
  }

  async function chartObjects(
    upload: {
      stagingKey: string;
      publishedKey: string;
    },
    environment: 'production' | 'sandbox' = 'production',
  ): Promise<boolean[]> {
    const { staging, public: publicBucket } = chartBuckets(environment);
    return [
      await objectExists(s3, staging, upload.stagingKey),
      await objectExists(s3, publicBucket, upload.publishedKey),
    ];
  }

  /** An accepted audio asset row with its private object on the store. */
  async function audioAsset(
    organizationId = ORG,
    endUserId = USER,
    environment: 'production' | 'sandbox' = 'production',
  ): Promise<{ assetId: string; objectKey: string }> {
    const assetId = `aud_${ulid()}`;
    const objectKey = `orgs/${organizationId}/speaking/${assetId}/original`;
    await pool.query(
      `INSERT INTO speaking_audio_assets
         (id, organization_id, end_user_id, environment, object_key,
          content_type, byte_size, accepted_at, retention_expires_at)
       VALUES ($1, $2, $3, $4, $5, 'audio/wav', 1024,
         now() - interval '1 hour', now() + interval '30 days')`,
      [assetId, organizationId, endUserId, environment, objectKey],
    );
    const bucket = audioBucket(environment);
    await putObject(s3, bucket, objectKey, 'audio');
    writtenObjects.push({ bucket, key: objectKey });
    return { assetId, objectKey };
  }

  function audioBucket(environment: 'production' | 'sandbox'): string {
    return environment === 'sandbox'
      ? OBJECT_STORE_BUCKETS.audioSandbox
      : OBJECT_STORE_BUCKETS.audioProduction;
  }

  async function audioObjectExists(
    objectKey: string,
    environment: 'production' | 'sandbox' = 'production',
  ): Promise<boolean> {
    return objectExists(s3, audioBucket(environment), objectKey);
  }

  it('removes the subject chart objects and leaves another Organization and End-User with the same id', async () => {
    const subject = await chartUpload();
    const otherOrganization = await chartUpload(OTHER_ORG, USER);
    const otherUser = await chartUpload(ORG, OTHER_USER);

    await expect(
      executorsFor()['writing_chart_uploads'](claim('writing_chart_uploads')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });

    expect(await chartObjects(subject)).toEqual([false, false]);
    expect(await chartObjects(otherOrganization)).toEqual([true, true]);
    expect(await chartObjects(otherUser)).toEqual([true, true]);
  });

  it('continues a chart retry after a real first pass was interrupted', async () => {
    const upload = await chartUpload();
    // The first pass deletes the staging object, then the store refuses the
    // public delete: the step cannot complete and the row stays for retry.
    let calls = 0;
    const failing = storeFailingAfter(() => {
      calls += 1;
      return calls > 1;
    });
    try {
      const interrupted = executorsFor({
        chart: new S3WritingChartUploadStorage(failing, CHART_STORAGE),
        audio: audioStorage,
        audioRepository,
      });

      await expect(
        interrupted['writing_chart_uploads'](claim('writing_chart_uploads')),
      ).resolves.toEqual({
        kind: 'progress',
        evidence: { erased: 0, pending: 1 },
      });
      expect(await chartObjects(upload)).toEqual([false, true]);
      const kept = await pool.query(
        'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
        [upload.assetId],
      );
      expect(kept.rowCount).toBe(1);
    } finally {
      failing.destroy();
    }

    // The retry resumes from the store's actual state and finishes the row.
    await expect(
      executorsFor()['writing_chart_uploads'](claim('writing_chart_uploads')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });
    expect(await chartObjects(upload)).toEqual([false, false]);
    const gone = await pool.query(
      'SELECT 1 FROM writing_chart_uploads WHERE id = $1',
      [upload.assetId],
    );
    expect(gone.rowCount).toBe(0);
  });

  it('removes the subject audio objects and leaves another Organization and End-User with the same id', async () => {
    const subject = await audioAsset();
    const otherOrganization = await audioAsset(OTHER_ORG, USER);
    const otherUser = await audioAsset(ORG, OTHER_USER);

    await expect(
      executorsFor()['speaking_audio'](claim('speaking_audio')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });

    expect(await audioObjectExists(subject.objectKey)).toBe(false);
    expect(await audioObjectExists(otherOrganization.objectKey)).toBe(true);
    expect(await audioObjectExists(otherUser.objectKey)).toBe(true);
  });

  it('removes the Sandbox subject chart objects and leaves the Sandbox other owners', async () => {
    const subject = await chartUpload(ORG, USER, 'sandbox');
    const otherOrganization = await chartUpload(OTHER_ORG, USER, 'sandbox');
    const otherUser = await chartUpload(ORG, OTHER_USER, 'sandbox');

    await expect(
      executorsFor({
        chart: sandboxChartStorage,
        audio: audioStorage,
        audioRepository,
      })['writing_chart_uploads'](claim('writing_chart_uploads')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });

    expect(await chartObjects(subject, 'sandbox')).toEqual([false, false]);
    expect(await chartObjects(otherOrganization, 'sandbox')).toEqual([
      true,
      true,
    ]);
    expect(await chartObjects(otherUser, 'sandbox')).toEqual([true, true]);
  });

  it('removes the Sandbox subject audio objects and leaves the Sandbox other owners', async () => {
    const subject = await audioAsset(ORG, USER, 'sandbox');
    const otherOrganization = await audioAsset(OTHER_ORG, USER, 'sandbox');
    const otherUser = await audioAsset(ORG, OTHER_USER, 'sandbox');

    await expect(
      executorsFor()['speaking_audio'](claim('speaking_audio')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });

    expect(await audioObjectExists(subject.objectKey, 'sandbox')).toBe(false);
    expect(
      await audioObjectExists(otherOrganization.objectKey, 'sandbox'),
    ).toBe(true);
    expect(await audioObjectExists(otherUser.objectKey, 'sandbox')).toBe(true);
  });

  it('continues an audio retry after the object was already deleted', async () => {
    const asset = await audioAsset();
    await deleteObjectIfPresent(
      s3,
      OBJECT_STORE_BUCKETS.audioProduction,
      asset.objectKey,
    );

    await expect(
      executorsFor()['speaking_audio'](claim('speaking_audio')),
    ).resolves.toMatchObject({
      kind: 'completed',
      evidence: { erased: 1, pending: 0 },
    });
    const { rowCount } = await pool.query(
      'SELECT 1 FROM speaking_audio_assets WHERE id = $1',
      [asset.assetId],
    );
    expect(rowCount).toBe(0);
  });

  it('records an unavailable store as a non-completed step with a retryable error code', async () => {
    const upload = await chartUpload();
    const asset = await audioAsset();
    const unreachable = objectStoreClientAt({
      ...objectStoreTarget(),
      port: 9,
    });
    const unreachableAudioClient = createFixturePrismaClient(testDatabaseUrl());
    try {
      const unavailable = executorsFor({
        chart: new S3WritingChartUploadStorage(unreachable, CHART_STORAGE),
        audio: new S3SpeakingAudioAssetStorage(unreachable, AUDIO_STORAGE),
        audioRepository: new PostgresSpeakingAudioErasureRepository(
          unreachableAudioClient,
        ),
      });
      // Four sweeps: drain first, then both store steps once per sweep.
      await sweep(operationId, unavailable, 4);
    } finally {
      await unreachableAudioClient.close();
      unreachable.destroy();
    }

    // With the store unreachable, neither step completed:
    // - the chart step stays pending, having retried 3 times, each recording
    //   one batch of {erased: 0, pending: 1} (batch_count 3, the totals summed);
    // - the audio step is unresolved with storage_unavailable after 3 tries,
    //   and an unresolved outcome overwrites evidence with nothing.
    let steps = await stepRows();
    expect(stepRow(steps, 'writing_chart_uploads')).toEqual({
      stepName: 'writing_chart_uploads',
      status: 'pending',
      attempts: 3,
      lastErrorCode: null,
      evidence: {
        erased: 0,
        pending: 1,
        batch_count: 3,
        batches: [
          { erased: 0, pending: 1 },
          { erased: 0, pending: 1 },
          { erased: 0, pending: 1 },
        ],
      },
    });
    expect(stepRow(steps, 'speaking_audio')).toEqual({
      stepName: 'speaking_audio',
      status: 'unresolved',
      attempts: 3,
      lastErrorCode: 'storage_unavailable',
      evidence: {},
    });

    // The store returns: four more sweeps finish both steps on one more batch
    // each, so their attempts and batch counts advance by exactly one.
    await sweep(operationId, executorsFor(), 4);
    steps = await stepRows();
    expect(stepRow(steps, 'writing_chart_uploads')).toEqual({
      stepName: 'writing_chart_uploads',
      status: 'completed',
      attempts: 4,
      lastErrorCode: null,
      evidence: {
        erased: 1,
        pending: 0,
        batch_count: 4,
        batches: [
          { erased: 0, pending: 1 },
          { erased: 0, pending: 1 },
          { erased: 0, pending: 1 },
          { erased: 1, pending: 0 },
        ],
      },
    });
    expect(stepRow(steps, 'speaking_audio')).toEqual({
      stepName: 'speaking_audio',
      status: 'completed',
      attempts: 4,
      lastErrorCode: null,
      evidence: {
        erased: 1,
        pending: 0,
        batch_count: 1,
        batches: [{ erased: 1, pending: 0 }],
      },
    });
    expect(await chartObjects(upload)).toEqual([false, false]);
    expect(await audioObjectExists(asset.objectKey)).toBe(false);
  });

  /** Runs the real sweep for one workflow's steps. */
  async function sweep(
    operation: string,
    executors: ReturnType<typeof executorsFor>,
    rounds: number,
  ): Promise<void> {
    const owned = {
      claim: async (
        environment: Parameters<typeof store.claim>[0],
        worker: string,
        limit: number,
      ) =>
        (await store.claim(environment, worker, limit)).filter(
          (item) => item.operationId === operation,
        ),
      record: async (
        item: Parameters<typeof store.record>[0],
        outcome: Parameters<typeof store.record>[1],
      ) => await store.record(item, outcome),
    };
    for (let round = 0; round < rounds; round += 1) {
      await new RunEndUserErasureSweep(owned, executors).run(
        'production',
        'worker',
        5,
      );
    }
  }
});

/**
 * A second real client for the same store, where every request after the
 * predicate turns true fails like an outage. A test stops the first pass
 * after a fixed number of successful deletes without touching the shared
 * client.
 */
function storeFailingAfter(shouldFail: () => boolean): S3Client {
  const failing = objectStoreClientAt(objectStoreTarget());
  failing.middlewareStack.add(
    (next) => async (args) => {
      if (shouldFail()) {
        throw Object.assign(new Error('store refused the request'), {
          name: 'ServiceUnavailable',
          $metadata: { httpStatusCode: 503 },
        });
      }
      return next(args);
    },
    { step: 'finalizeRequest', name: 'failingStore' },
  );
  return failing;
}
