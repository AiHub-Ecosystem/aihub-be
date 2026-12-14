import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type Server, createServer } from 'node:http';
import { join } from 'node:path';

import { Queue } from 'bullmq';
import { Pool } from 'pg';
import { ulid } from 'ulid';

import { quotaKeyForMonth } from '@/modules/metering/quota/application/quota-key';
import { quotaPeriod } from '@/modules/metering/quota/application/quota-period';
import { SPEAKING_GRADING_JOB_QUEUE_NAMES } from '@/modules/speaking/grading-jobs/infrastructure/queue/bullmq-speaking-grading-job.queue';

import { isRecord } from '@/common/is-record';
import { fixtureJson } from '../../support/fixtures/json-fixtures';
import { sandboxTestRedisUrl, testDatabaseUrl } from '../shared/database';
import { openFlushedSandboxRedis } from '../shared/fixtures/flushed-sandbox-redis';
import { type TestWorker, listen, startWorker } from './app-worker';

// Unique per run: Jest runs the lane serially, but a leftover row from an
// earlier run would give this job an unrelated Organization's running count.
const RUN_ID = ulid();
const ORGANIZATION_ID = `org_shutdown_regression_${RUN_ID}`;
const API_KEY_ID = `key_shutdown_regression_${RUN_ID}`;
const END_USER_ID = 'learner';
const AUDIO_ASSET_ID = `aud_${ulid()}`;
const JOB_ID = `sgj_${ulid()}`;
const STOP_FILE = join(process.cwd(), 'temp', `shutdown-${JOB_ID}.stop`);
const TEMP_DIR = join(process.cwd(), 'temp');
const providerResponse = fixtureJson(
  'ai-speaking',
  'grading-v2-question-post.200.json',
);
const providerPriorities = fixtureJson(
  'ai-speaking',
  'grading-v2-error-priority.provider-sample.json',
);
if (
  !isRecord(providerResponse) ||
  !isRecord(providerResponse['data']) ||
  !isRecord(providerPriorities)
) {
  throw new Error(
    'Speaking provider fixtures must contain data and priorities',
  );
}
providerResponse['data']['error_priority'] =
  providerPriorities['question_result'];
const PROVIDER_RESPONSE = Buffer.from(JSON.stringify(providerResponse));

describe('a held Speaking grading job across SIGTERM', () => {
  let worker: TestWorker | undefined;
  let provider: Server | undefined;
  let queue: Queue<{ jobId: string }> | undefined;

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    if (provider !== undefined) {
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider?.close(() => resolve()));
      provider = undefined;
    }
    await queue?.close();
    queue = undefined;
    rmSync(STOP_FILE, { force: true });
    if (existsSync(TEMP_DIR) && readdirSync(TEMP_DIR).length === 0) {
      rmSync(TEMP_DIR, { recursive: true, force: true });
    }
  });

  it('finishes the job the provider already graded instead of failing it on teardown', async () => {
    let announceHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      announceHeld = resolve;
    });
    let releaseCall!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    provider = createServer((request, response) => {
      request.resume();
      request.once('end', () => {
        announceHeld();
        void released.then(() => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(PROVIDER_RESPONSE);
          return undefined;
        });
      });
    });
    const downstreamUrl = await listen(provider);
    const redisUrl = sandboxTestRedisUrl();
    const redis = await openFlushedSandboxRedis();
    mkdirSync(TEMP_DIR, { recursive: true });
    worker = await startWorker({
      downstreamUrl,
      redisUrl,
      workerSpec: 'shutdown-grading.worker.spec.ts',
      env: {
        NODE_ENV: 'development',
        DATABASE_URL: testDatabaseUrl(),
        SEAWEEDFS_AUDIO_ASSET_BUCKET: 'aihub-speaking-recordings',
        AIHUB_TEST_STOP_FILE: STOP_FILE,
        // The CI lane captures child output only to report it on failure.
        AIHUB_TEST_LOGS: '1',
      },
    });
    await redis.quit();

    const pool = new Pool({ connectionString: testDatabaseUrl() });
    // Leftover jobs from earlier specs would be claimed by this worker first:
    // a queued one as the target job, an old one as an expiry update, either
    // way consuming the single Bull job this spec enqueues.
    await pool.query(
      `UPDATE speaking_grading_jobs
       SET status = 'failed', completed_at = now(), lease_expires_at = NULL
       WHERE status IN ('queued', 'running') AND job_id <> $1`,
      [JOB_ID],
    );
    let childOutput = '';
    worker.child.stdout?.on('data', (chunk: Buffer) => {
      childOutput += chunk.toString();
    });
    worker.child.stderr?.on('data', (chunk: Buffer) => {
      childOutput += chunk.toString();
    });
    let exit: { code: number | null; signal: string | null } | undefined;
    try {
      await pool.query(
        `INSERT INTO organizations (id, name, status, entitlements, max_concurrent, monthly_request_quota)
         VALUES ($1, 'Shutdown regression', 'active', ARRAY['speaking'], 4, 1000)
         ON CONFLICT (id) DO NOTHING`,
        [ORGANIZATION_ID],
      );
      await pool.query(
        `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, scopes, allowed_environments, status)
         VALUES ($1, $2, decode(repeat('ab', 32), 'hex'), 'ak_shutdown', 'Shutdown regression', ARRAY['speaking.grade'], ARRAY['production'], 'active')
         ON CONFLICT (id) DO NOTHING`,
        [API_KEY_ID, ORGANIZATION_ID],
      );
      await pool.query(
        `INSERT INTO speaking_audio_assets
           (id, organization_id, end_user_id, environment, object_key, content_type, byte_size, accepted_at, retention_expires_at)
         VALUES ($1, $2, $3, 'production', $4, 'audio/wav', 128, now(), now() + INTERVAL '1 hour')
         ON CONFLICT (id) DO NOTHING`,
        [
          AUDIO_ASSET_ID,
          ORGANIZATION_ID,
          END_USER_ID,
          `orgs/${ORGANIZATION_ID}/speaking/${AUDIO_ASSET_ID}/original`,
        ],
      );
      await pool.query(
        `INSERT INTO speaking_grading_jobs
           (job_id, organization_id, end_user_id, environment, api_key_id, quota_tracked,
            quota_unverified, max_concurrent, audio_asset_id, part, question_id, status,
            created_at, identity_mode, quota_reservation_active)
         VALUES ($1, $2, $3, 'production', $4, true, false, 4, $5, 1, 'p1_hometown', 'queued', now(), 'declared_id', false)`,
        [JOB_ID, ORGANIZATION_ID, END_USER_ID, API_KEY_ID, AUDIO_ASSET_ID],
      );

      queue = new Queue(SPEAKING_GRADING_JOB_QUEUE_NAMES.production, {
        connection: { url: redisUrl, maxRetriesPerRequest: null },
      });
      const quotaRedis = await openFlushedSandboxRedis();
      await quotaRedis.set(
        quotaKeyForMonth(ORGANIZATION_ID, quotaPeriod(new Date()).key),
        '0',
      );
      await quotaRedis.quit();
      await queue.add(
        'grade',
        { jobId: JOB_ID },
        {
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
          jobId: JOB_ID,
        },
      );

      let timeout: ReturnType<typeof setTimeout> | undefined;
      // real-timer-ok: bound a separate app process reaching the provider.
      const reachedProvider = await Promise.race([
        held.then(() => true),
        new Promise<false>((resolve) => {
          timeout = setTimeout(() => resolve(false), 30_000);
        }),
      ]);
      clearTimeout(timeout);
      if (!reachedProvider) {
        const stuck = await pool.query(
          'SELECT status, error_code, dispatch_started_at FROM speaking_grading_jobs WHERE job_id = $1',
          [JOB_ID],
        );
        const others = await pool.query(
          `SELECT job_id, organization_id, status, created_at FROM speaking_grading_jobs
           WHERE status IN ('queued', 'running') AND job_id <> $1`,
          [JOB_ID],
        );
        const bullJob = await queue.getJob(JOB_ID);
        throw new Error(
          `The grading call never reached the provider: ${JSON.stringify(stuck.rows)} others=${JSON.stringify(others.rows)} bull=${JSON.stringify(bullJob === undefined ? 'gone' : await bullJob.getState())} counts=${JSON.stringify(await queue.getJobCounts())} child=${JSON.stringify({ exitCode: worker.child.exitCode, signalCode: worker.child.signalCode })}\nchild output (${childOutput.length} chars): ${JSON.stringify(childOutput.slice(-12_000))}`,
        );
      }
      const child = worker.child;
      const stopping = new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) =>
        child.once('exit', (code, signal) => resolve({ code, signal })),
      );
      writeFileSync(STOP_FILE, 'stop');
      // The provider call stays held until the worker has begun to stop, so
      // the teardown, not the provider's speed, decides the job's outcome.
      const beganWaitingAt = Date.now();
      while (!childOutput.includes('shutdown SIGTERM began')) {
        if (Date.now() - beganWaitingAt > 30_000) {
          throw new Error('the worker never began shutdown');
        }
        // real-timer-ok: poll a separate app process's stderr.
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      releaseCall();
      let stopTimeout: ReturnType<typeof setTimeout> | undefined;
      // real-timer-ok: bound a separate app process shutting down.
      const stoppedInTime = await Promise.race([
        stopping.then((outcome) => outcome),
        new Promise<undefined>((resolve) => {
          stopTimeout = setTimeout(() => resolve(undefined), 90_000);
        }),
      ]);
      clearTimeout(stopTimeout);
      if (stoppedInTime === undefined) {
        throw new Error('the worker did not exit after the graceful stop');
      }
      exit = stoppedInTime;
    } finally {
      await pool.end();
    }

    expect(exit).toEqual({ code: 0, signal: null });
    // The permit release goes through the gateway client, which stays open
    // until after the worker; a failing final release expires through
    // ADR-0212's stale-lease window with no extra retry (ADR-0262 decision 4).
    const evidence = new Pool({ connectionString: testDatabaseUrl() });
    try {
      const job = await evidence.query<{ status: string }>(
        'SELECT status, error_code, dispatch_started_at, completed_at FROM speaking_grading_jobs WHERE job_id = $1',
        [JOB_ID],
      );
      if (job.rows[0]?.status !== 'succeeded') {
        throw new Error(`job did not succeed: ${JSON.stringify(job.rows)}`);
      }
      const attempt = await evidence.query(
        'SELECT outcome FROM dispatch_attempts WHERE request_id = $1',
        [JOB_ID],
      );
      expect(attempt.rows).toEqual([{ outcome: 'response_received' }]);
      const usage = await evidence.query(
        'SELECT metering_status FROM usage_records WHERE request_id = $1',
        [JOB_ID],
      );
      expect(usage.rows).toHaveLength(1);
      expect(usage.rows[0]).not.toEqual({
        metering_status: 'quota_unverified',
      });
    } finally {
      await evidence.end();
    }
  }, 120_000);
});
