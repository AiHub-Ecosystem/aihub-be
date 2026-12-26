import { ulid } from 'ulid';

import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  SpeakingGradingJobsHarness,
  json,
} from '../../../../../test/support/speaking/speaking-grading-jobs.controller.spec-support';
import {
  ASSET_ID,
  JOB_ID,
  OWNER,
  REQUEST_BODY,
  seededJob,
  speakingAsset,
} from '../../../../../test/support/speaking/speaking-grading-jobs.fixtures';

describe('Speaking grading jobs HTTP flow', () => {
  const harness = new SpeakingGradingJobsHarness();

  beforeAll(() => harness.init());

  beforeEach(() => harness.reset());

  afterAll(() => harness.close());
  it('accepts and queues a job with the catalog no-store header', async () => {
    const response = await harness.submit();
    const accepted = json(response) as {
      data: { job_id: string; status: string };
      meta: { request_id: string };
    };

    expect(response.statusCode).toBe(202);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['idempotent-replay']).toBeUndefined();
    expect(accepted.data.job_id).toMatch(/^sgj_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(accepted.data.status).toBe('queued');
    expect(accepted.meta.request_id).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(harness.repository.jobs.size).toBe(1);
    expect(harness.queue.enqueued).toEqual([expect.any(String)]);
    expect(harness.admissionCalls).toHaveLength(1);
    expect(harness.repository.roomChecks).toEqual([0]);
    expect(harness.pollRateLimitCalls).toBe(0);
    const job = [...harness.repository.jobs.values()][0];
    expect(job).toMatchObject({
      maxConcurrent: 4,
      quotaTracked: true,
      identityMode: 'declared_id',
    });
  });

  it('refuses a graded admission with 429 and creates no job', async () => {
    harness.admissionDecision = { stage: 'rate_limit', retryAfterMs: 1000 };

    const response = await harness.submit();

    expect(response.statusCode).toBe(429);
    expect(json(response)).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(harness.repository.jobs.size).toBe(0);
    expect(harness.queue.enqueued).toHaveLength(0);
  });

  it('refuses a zero-quota Production Organization with 403 and creates no job', async () => {
    harness.monthlyQuota = 0;

    const response = await harness.submit();

    expect(response.statusCode).toBe(403);
    expect(json(response)).toMatchObject({
      error: { code: 'PRODUCTION_ACCESS_REQUIRED' },
    });
    expect(harness.repository.jobs.size).toBe(0);
    expect(harness.queue.enqueued).toHaveLength(0);
    expect(harness.admissionCalls).toEqual([]);
  });

  it('passes the full quota to pre-lock admission and refuses against locked reservations', async () => {
    const now = new Date();
    harness.repository.seed({
      ...seededJob('queued'),
      jobId: `${JOB_ID.slice(0, -1)}2`,
      createdAt: now,
    });
    harness.repository.seed({
      ...seededJob('running'),
      jobId: `${JOB_ID.slice(0, -1)}3`,
      createdAt: now,
    });

    const response = await harness.submit();

    expect(response.statusCode).toBe(429);
    expect(json(response)).toMatchObject({ error: { code: 'QUOTA_EXCEEDED' } });
    expect(harness.admissionCalls[0]?.monthlyRequestQuota).toBe(2);
    expect(harness.repository.roomChecks).toEqual([2]);
    expect(harness.repository.jobs.size).toBe(2);
    expect(harness.queue.enqueued).toHaveLength(0);
  });

  it('maps a late in-flight refusal to QUOTA_EXCEEDED without creating a job', async () => {
    harness.repository.refuseInFlight = true;

    const response = await harness.submit();

    expect(response.statusCode).toBe(429);
    expect(json(response)).toMatchObject({ error: { code: 'QUOTA_EXCEEDED' } });
    expect(harness.repository.jobs.size).toBe(0);
    expect(harness.queue.enqueued).toHaveLength(0);
  });

  it.each([
    ['another End-User', { 'x-user-identity': 'user_other' }],
    ['another Organization', { 'x-test-org': 'org_other' }],
    ['another Environment', { 'x-test-environment': 'sandbox' }],
  ])('hides an Audio asset owned by %s', async (_label, extraHeaders) => {
    const response = await harness.submit(
      REQUEST_BODY,
      harness.headers(extraHeaders),
    );

    expect(response.statusCode).toBe(404);
    expect(json(response)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(harness.repository.jobs.size).toBe(0);
    expect(harness.admissionCalls).toHaveLength(1);
    expect(harness.admissionCalls[0]?.monthlyRequestQuota).toBeNull();
  });

  it('hides an expired Audio asset as NOT_FOUND', async () => {
    harness.audioRepository.assets.set(
      ASSET_ID,
      speakingAsset(OWNER, new Date(Date.now() - 1)),
    );

    const response = await harness.submit();

    expect(response.statusCode).toBe(404);
    expect(json(response)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(harness.repository.jobs.size).toBe(0);
    expect(harness.admissionCalls).toHaveLength(1);
  });

  it('rate-limits an asset probe instead of answering NOT_FOUND', async () => {
    harness.admissionDecision = { stage: 'rate_limit', retryAfterMs: 1000 };

    const response = await harness.submit({
      ...REQUEST_BODY,
      audio_asset_id: 'aud_' + ulid(),
    });

    expect(response.statusCode).toBe(429);
    expect(json(response)).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(harness.repository.jobs.size).toBe(0);
    expect(harness.admissionCalls).toHaveLength(1);
    expect(harness.admissionCalls[0]?.monthlyRequestQuota).toBeNull();
  });

  it('replays the original 202 for a matching idempotency key and refuses a different body', async () => {
    const idempotencyKey = harness.key();
    const first = await harness.submit(
      REQUEST_BODY,
      harness.headers({ 'idempotency-key': idempotencyKey }),
    );
    const replay = await harness.submit(
      REQUEST_BODY,
      harness.headers({ 'idempotency-key': idempotencyKey }),
    );
    const changed = await harness.submit(
      { ...REQUEST_BODY, question_id: 'p1_work' },
      harness.headers({ 'idempotency-key': idempotencyKey }),
    );

    expect(first.statusCode).toBe(202);
    expect(first.headers['idempotent-replay']).toBeUndefined();
    expect(replay.statusCode).toBe(202);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(json(replay)).toMatchObject({
      data: (json(first) as { data: unknown }).data,
    });
    expect(changed.statusCode).toBe(409);
    expect(changed.headers['idempotent-replay']).toBeUndefined();
    expect(json(changed)).toMatchObject({
      error: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(harness.repository.jobs.size).toBe(1);
    expect(harness.queue.enqueued).toHaveLength(1);
    expect(harness.admissionCalls).toHaveLength(3);
    expect(
      harness.admissionCalls.map((call) => call.monthlyRequestQuota),
    ).toEqual([2, null, null]);
    expect(harness.admissionCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          idempotencyKey,
          operation: 'speaking.v2.question-grading',
        }),
      ]),
    );
  });

  it('admission-checks a Sandbox replay without reserving another dispatch', async () => {
    const sandboxOwner = { ...OWNER, environment: 'sandbox' as const };
    const requestHeaders = harness.headers({
      'x-test-environment': 'sandbox',
      'idempotency-key': harness.key(),
    });
    harness.audioRepository.seed(speakingAsset(sandboxOwner));

    const first = await harness.submit(REQUEST_BODY, requestHeaders);
    const replay = await harness.submit(REQUEST_BODY, requestHeaders);

    expect(first.statusCode).toBe(202);
    expect(first.headers['idempotent-replay']).toBeUndefined();
    expect(replay.statusCode).toBe(202);
    expect(replay.headers['idempotent-replay']).toBe('true');
    expect(harness.repository.jobs.size).toBe(1);
    expect(harness.admissionCalls).toHaveLength(2);
    expect(
      harness.admissionCalls.map((call) => call.monthlyRequestQuota),
    ).toEqual([null, null]);
    expect(harness.sandboxReservations).toHaveLength(1);
  });

  it('returns a retryable internal error when Sandbox policy is unavailable', async () => {
    harness.sandboxFailure = new AppError({
      code: 'INTERNAL_ERROR',
      message: 'Sandbox organization policy is unavailable',
      retryable: true,
    });
    harness.audioRepository.seed(
      speakingAsset({ ...OWNER, environment: 'sandbox' }),
    );

    const response = await harness.submit(
      REQUEST_BODY,
      harness.headers({
        'x-test-environment': 'sandbox',
        'idempotency-key': harness.key(),
      }),
    );

    expect(response.statusCode).toBe(500);
    expect(json(response)).toMatchObject({
      error: { code: 'INTERNAL_ERROR', retryable: true },
    });
    expect(harness.repository.jobs.size).toBe(0);
    expect(harness.queue.enqueued).toHaveLength(0);
  });

  it('recovers the original job when idempotency completion failed and retry reclaims reservation', async () => {
    const idempotencyKey = harness.key();
    let failComplete = true;
    const originalComplete = harness.idempotencyRepo.complete.bind(
      harness.idempotencyRepo,
    );
    harness.idempotencyRepo.complete = async (completeInput) => {
      if (failComplete) {
        failComplete = false;
        throw new Error('idempotency storage unavailable');
      }
      return originalComplete(completeInput);
    };

    try {
      const first = await harness.submit(
        REQUEST_BODY,
        harness.headers({ 'idempotency-key': idempotencyKey }),
      );
      expect(first.statusCode).toBe(500);
      expect(harness.repository.jobs.size).toBe(1);
      const originalJobId = [...harness.repository.jobs.values()][0]?.jobId;

      harness.repository.backlogFailure = new AppError({
        code: 'DATABASE_UNAVAILABLE',
        message: 'unavailable',
        retryable: true,
      });

      const retry = await harness.submit(
        REQUEST_BODY,
        harness.headers({ 'idempotency-key': idempotencyKey }),
      );
      expect(retry.statusCode).toBe(202);
      // No completed record existed, so this retry ran the work again; it is
      // not a replay even though it found the job the first attempt created.
      expect(retry.headers['idempotent-replay']).toBeUndefined();
      expect(json(retry)).toMatchObject({
        data: { job_id: originalJobId, status: 'queued' },
      });
      expect(harness.repository.jobs.size).toBe(1);
    } finally {
      harness.idempotencyRepo.complete = originalComplete;
    }
  });

  it('answers 202 if enqueue fails after the durable job is created', async () => {
    harness.queue.failNext = true;

    const response = await harness.submit();

    expect(response.statusCode).toBe(202);
    expect(harness.repository.jobs.size).toBe(1);
    expect(harness.queue.attempts).toHaveLength(1);
    expect(harness.queue.enqueued).toHaveLength(0);
  });

  it('polls a succeeded job with the catalog no-store header and result', async () => {
    harness.repository.seed(seededJob('succeeded'));

    const response = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/grading-jobs/${JOB_ID}`,
      headers: harness.headers(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(json(response)).toMatchObject({
      data: {
        job_id: JOB_ID,
        status: 'succeeded',
        result: { meta: { response_id: 'resp_123' } },
      },
    });
    expect(harness.admissionCalls).toHaveLength(0);
    expect(harness.pollRateLimitCalls).toBe(1);
  });

  it('polls a failed job as 200 with its safe error', async () => {
    harness.repository.seed(seededJob('failed'));

    const response = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/grading-jobs/${JOB_ID}`,
      headers: harness.headers(),
    });

    expect(response.statusCode).toBe(200);
    expect(json(response)).toMatchObject({
      data: {
        job_id: JOB_ID,
        status: 'failed',
        error: { code: 'AUDIO_UNREADABLE', retryable: false },
      },
    });
    expect(harness.admissionCalls).toHaveLength(0);
  });

  it('returns NOT_FOUND for a foreign or malformed job id', async () => {
    harness.repository.seed(
      seededJob('succeeded', { ...OWNER, endUserId: 'user_other' }),
    );
    const foreign = await harness.app.inject({
      method: 'GET',
      url: `/v2/ielts/speaking/grading-jobs/${JOB_ID}`,
      headers: harness.headers(),
    });
    const malformed = await harness.app.inject({
      method: 'GET',
      url: '/v2/ielts/speaking/grading-jobs/not-a-job-id',
      headers: harness.headers(),
    });

    expect(foreign.statusCode).toBe(404);
    expect(json(foreign)).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(malformed.statusCode).toBe(404);
    expect(json(malformed)).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('keeps Speaking grading-job idempotency independent across Sandbox and Production (#2402)', async () => {
    const jobIdOf = (response: { readonly payload: string }): string => {
      const parsed = json(response);
      if (
        !isRecord(parsed) ||
        !isRecord(parsed['data']) ||
        typeof parsed['data']['job_id'] !== 'string'
      ) {
        throw new Error('response did not contain data.job_id');
      }
      return parsed['data']['job_id'];
    };
    const submitFor = (environment: 'sandbox' | 'production', key: string) =>
      harness.submit(
        REQUEST_BODY,
        harness.headers({
          'x-test-environment': environment,
          'idempotency-key': key,
        }),
      );

    // Production first (ASSET_ID seeded in production by harness):
    // Sandbox with the same key and exact same body probes Sandbox audio (404),
    // never replaying Production's 202.
    const prodFirst = await submitFor('production', 'speaking-env-key-1');
    const sbxSecond = await submitFor('sandbox', 'speaking-env-key-1');
    expect(prodFirst.statusCode).toBe(202);
    expect(sbxSecond.statusCode).toBe(404);
    const prodJobId = jobIdOf(prodFirst);
    const prodReplay = await submitFor('production', 'speaking-env-key-1');
    expect(prodReplay.statusCode).toBe(202);
    expect(jobIdOf(prodReplay)).toBe(prodJobId);

    // Reverse direction (Sandbox first with Sandbox-owned asset):
    // Production with the same key and exact same body probes Production (404),
    // never replaying Sandbox's 202.
    harness.reset();
    harness.audioRepository.assets.clear();
    harness.audioRepository.seed(
      speakingAsset({
        organizationId: OWNER.organizationId,
        endUserId: OWNER.endUserId,
        environment: 'sandbox',
      }),
    );

    const sbxFirst = await submitFor('sandbox', 'speaking-env-key-2');
    const prodSecond = await submitFor('production', 'speaking-env-key-2');
    expect(sbxFirst.statusCode).toBe(202);
    expect(prodSecond.statusCode).toBe(404);
    const sbxJobId = jobIdOf(sbxFirst);
    const sbxReplay = await submitFor('sandbox', 'speaking-env-key-2');
    expect(sbxReplay.statusCode).toBe(202);
    expect(jobIdOf(sbxReplay)).toBe(sbxJobId);
    expect(harness.repository.jobs.size).toBe(1);
  });
});
