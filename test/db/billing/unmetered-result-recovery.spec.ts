import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import type { QuotaCounterOverwriteRequest } from '@/modules/metering/quota/application/quota-counter.port';
import { QuotaReconciliationService } from '@/modules/metering/quota/application/quota-reconciliation';
import { PostgresMonthlyBillableUsage } from '@/modules/metering/quota/infrastructure/postgres-monthly-billable-usage';
import { PostgresQuotaReconciliationRepository } from '@/modules/metering/quota/infrastructure/postgres-quota-reconciliation.repository';
import { MeteringService } from '@/modules/metering/usage-recording/application/metering.service';
import type { UsageRecord } from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import {
  storeMeteringEvidenceForRequest,
  storedMeteringEvidence,
} from '@/modules/metering/usage-recording/application/recovery/stored-metering-evidence';
import { UnmeteredResultRecoveryService } from '@/modules/metering/usage-recording/application/recovery/unmetered-result-recovery';
import { PostgresUnmeteredResultRecoveryRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-unmetered-result-recovery.repository';
import { PostgresUsageRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage.repository';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';

import { SPEAKING_QUESTION_RESULT as RESULT } from '../../support/speaking/speaking-grading-jobs.fixtures';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';
import { createFixturePrismaClient } from '../shared/fixture-prisma-client';

const OPERATION = 'writing.v2.task1.grade' as const;
const SPEAKING_OPERATION = 'speaking.v2.question-grading' as const;
const ACTOR = 'student_1';
const KEY = 'ak_recovery';
const REQUEST_BODY = {
  question: 'Describe the chart.',
  chart_type: 'Bar Chart',
  essay: 'The chart shows a clear trend.',
  image_url: 'https://example.com/chart.png',
};
const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

interface WritingResult {
  readonly operation: string;
  readonly data: { readonly score: number };
  readonly downstreamMs: number;
  readonly usage: typeof USAGE;
  readonly models: readonly {
    readonly provider: string;
    readonly name: string;
  }[];
}

let pool: Pool;
const client = createFixturePrismaClient(
  testDatabaseUrl(),
  undefined,
  'unmetered-recovery',
);
const idempotencyRepository = new PostgresIdempotencyRepository(client);
const idempotencyService = new IdempotencyService(idempotencyRepository);
const usageRepository = new PostgresUsageRepository(client);
const recoveryRepository = new PostgresUnmeteredResultRecoveryRepository(
  client,
);
const recovery = new UnmeteredResultRecoveryService(
  recoveryRepository,
  usageRepository,
);
const speakingRepository = new PostgresSpeakingGradingJobRepository(
  client,
  releaseSandboxDispatchReservations,
  { read: async () => 0 },
);
const monthlyUsage = new PostgresMonthlyBillableUsage(client);

let organizationId: string;

beforeAll(() => {
  pool = createTestPool();
});

afterAll(async () => {
  await pool.end();
  await client.$disconnect();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query(
    'TRUNCATE speaking_grading_jobs, idempotency_records, usage_records, billing_month_closures',
  );
  organizationId = `org_${ulid()}`;
  await pool.query(
    `INSERT INTO organizations (id, name, status, monthly_request_quota)
     VALUES ($1, $1, 'active', 100)`,
    [organizationId],
  );
  await pool.query(
    `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name, internal)
     VALUES ($1, $2, sha256(convert_to($1, 'UTF8')), 'aihub_prod_x', $1, false)`,
    [KEY, organizationId],
  );
});

function evidenceProvider(requestId: string, receivedAt: Date) {
  return storeMeteringEvidenceForRequest({
    evidence: {
      operation: OPERATION,
      organizationId,
      apiKeyId: KEY,
      environment: 'production',
      actorId: ACTOR,
      settled: false,
    },
    requestId,
    receivedAt,
  });
}

async function executeWriting(input: {
  readonly requestId: string;
  readonly idempotencyKey?: string;
  readonly workDelayMs?: number;
  readonly responseDeadlineMs?: number;
  readonly calls: { count: number };
}): Promise<WritingResult> {
  const receivedAt = new Date();
  const workResult: WritingResult = {
    operation: OPERATION,
    data: { score: 7 },
    downstreamMs: 50,
    usage: USAGE,
    models: [{ provider: 'provider-y', name: 'model-x' }],
  };
  const execution = await idempotencyService.execute<WritingResult>(
    {
      organizationId,
      operation: OPERATION,
      environment: 'production',
      idempotencyKey: input.idempotencyKey ?? `key-${input.requestId}`,
      actorId: ACTOR,
      requestBody: REQUEST_BODY,
      requestId: input.requestId,
      timeoutMs: 60_000,
      signal: new AbortController().signal,
      deadlineAt: new Date(
        receivedAt.getTime() + (input.responseDeadlineMs ?? 5_000),
      ),
      storeMeteringEvidence: evidenceProvider(input.requestId, receivedAt),
    },
    async () => {
      input.calls.count += 1;
      if (input.workDelayMs !== undefined) {
        await new Promise(
          (resolve) => setTimeout(resolve, input.workDelayMs), // real-timer-ok: the background completion only happens in wall-clock time past the response deadline
        );
      }
      return workResult;
    },
    (value) => value as WritingResult,
  );
  return execution.result;
}

async function backdateIdempotency(
  requestId: string,
  interval: string,
): Promise<void> {
  await pool.query(
    `UPDATE idempotency_records SET completed_at = now() - INTERVAL '${interval}' WHERE request_id = $1`,
    [requestId],
  );
}

interface UsageRow {
  readonly request_id: string;
  readonly billable_requests: number;
  readonly billing_basis: string;
  readonly metering_status: string;
  readonly recovered_at: Date | null;
  readonly input_tokens: number | null;
}

async function usageRows(): Promise<readonly UsageRow[]> {
  const result = await pool.query<UsageRow>(
    `SELECT request_id, billable_requests, billing_basis, metering_status,
            recovered_at, input_tokens
     FROM usage_records ORDER BY request_id`,
  );
  return result.rows;
}

describe('Unmetered result recovery (#510)', () => {
  it('recovers the original row after a transient finalization failure, without another dispatch', async () => {
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    await executeWriting({ requestId, calls });
    expect(calls.count).toBe(1);

    // The normal finalization write is lost (transient insert failure).
    const failingFinalizer = new MeteringService({
      insert: async () => {
        throw new Error('transient database failure');
      },
    });
    await failingFinalizer.finalize({
      requestId,
      organizationId,
      apiKeyId: KEY,
      actorId: ACTOR,
      operation: OPERATION,
      environment: 'production',
      outcome: 'success',
      httpStatus: 200,
      totalMs: 100,
      modelCalled: true,
      usage: USAGE,
    });
    expect(await usageRows()).toHaveLength(0);

    await backdateIdempotency(requestId, '10 minutes');
    await expect(recovery.recover(new Date())).resolves.toBe(1);

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      request_id: requestId,
      billable_requests: 1,
      billing_basis: 'response',
      metering_status: 'complete',
      input_tokens: 10,
    });
    expect(rows[0]?.recovered_at).not.toBeNull();
    expect(calls.count).toBe(1);

    // Repeated sweeps leave exactly one row.
    await recovery.recover(new Date());
    expect(await usageRows()).toHaveLength(1);
  });

  it('a non-billable foreground replay row does not mask the missing original', async () => {
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    const key = `key-${ulid()}`;
    await executeWriting({ requestId, idempotencyKey: key, calls });

    // Replay is served from the stored result; its own row is non-billable.
    const replay = await executeWriting({
      requestId: `req_${ulid()}`,
      idempotencyKey: key,
      calls,
    });
    expect(replay.data).toEqual({ score: 7 });
    expect(calls.count).toBe(1);
    await new MeteringService(usageRepository).finalize({
      requestId: `req_replay_${ulid()}`,
      organizationId,
      apiKeyId: KEY,
      actorId: ACTOR,
      operation: OPERATION,
      environment: 'production',
      outcome: 'success',
      httpStatus: 200,
      totalMs: 20,
      modelCalled: true,
      idempotentReplay: true,
      usage: USAGE,
    });

    await backdateIdempotency(requestId, '10 minutes');
    await recovery.recover(new Date());

    const rows = await usageRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.request_id === requestId)).toMatchObject({
      billable_requests: 1,
      billing_basis: 'response',
    });
    expect(
      rows.find((row) => row.request_id === requestId)?.recovered_at,
    ).not.toBeNull();
  });

  it('recovers a background completion stored before the process died (#944/#510)', async () => {
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    await expect(
      executeWriting({
        requestId,
        calls,
        workDelayMs: 90,
        responseDeadlineMs: 40,
      }),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

    // The background work stores its result after the 504; no charge ran.
    const deadline = Date.now() + 5_000;
    for (;;) {
      const stored = await pool.query<{ state: string }>(
        'SELECT state FROM idempotency_records WHERE request_id = $1',
        [requestId],
      );
      if (stored.rows[0]?.state === 'completed') break;
      if (Date.now() > deadline)
        throw new Error('background completion never stored');
      // real-timer-ok: polling for wall-clock background completion under test
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await usageRows()).toHaveLength(0);

    await backdateIdempotency(requestId, '10 minutes');
    await recovery.recover(new Date());

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      request_id: `${requestId}:background`,
      billable_requests: 1,
      billing_basis: 'background_completion',
    });
    expect(calls.count).toBe(1);
  });

  it('never writes into a closed billing month and reports it on the gauge', async () => {
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    await executeWriting({ requestId, calls });
    await pool.query(
      `INSERT INTO billing_month_closures
         (organization_id, billing_month, operation, billable_requests,
          adjustment_requests, total_requests, closed_by)
       VALUES ($1, date_trunc('month', now())::date, $2, 0, 0, 0, 'operator')`,
      [organizationId, OPERATION],
    );

    await backdateIdempotency(requestId, '10 minutes');
    await expect(recovery.recover(new Date())).resolves.toBe(0);
    expect(await usageRows()).toHaveLength(0);
    await expect(
      recoveryRepository.countUnmeteredByReason(new Date()),
    ).resolves.toMatchObject({ closedMonth: 1 });
  });

  it('counts expiring and stale unmetered results by reason', async () => {
    const calls = { count: 0 };
    const expiringId = `req_${ulid()}`;
    const staleId = `req_${ulid()}`;
    await executeWriting({ requestId: expiringId, calls });
    await executeWriting({ requestId: staleId, calls });
    await pool.query(
      `UPDATE idempotency_records
       SET completed_at = now() - INTERVAL '2 hours',
           expires_at = CASE WHEN request_id = $1
                             THEN now() + INTERVAL '30 minutes'
                             ELSE now() + INTERVAL '20 hours' END`,
      [expiringId],
    );

    await expect(
      recoveryRepository.countUnmeteredByReason(new Date()),
    ).resolves.toEqual({
      closedMonth: 0,
      writeFailedAfter1h: 1,
      expiringWithoutUsage: 1,
    });
  });

  it('inserts are idempotent by request ID (ON CONFLICT DO NOTHING)', async () => {
    const record: UsageRecord = {
      requestId: `req_${ulid()}`,
      organizationId,
      apiKeyId: KEY,
      service: 'writing',
      operation: OPERATION,
      environment: 'production',
      outcome: 'success',
      httpStatus: 200,
      billableRequests: 1,
      meteringStatus: 'complete',
      totalMs: 10,
      billingBasis: 'response',
    };
    await usageRepository.insert(record);
    await expect(usageRepository.insert(record)).resolves.toBeUndefined();
    expect(await usageRows()).toHaveLength(1);
  });
});

function makeSpeakingJob(): NewSpeakingGradingJob {
  return {
    jobId: `sgj_${ulid()}`,
    organizationId,
    endUserId: ACTOR,
    environment: 'production',
    identityMode: 'signed_assertion',
    apiKeyId: KEY,
    maxConcurrent: 3,
    quotaTracked: true,
    quotaUnverified: false,
    audioAssetId: `aud_${ulid()}`,
    request: { part: 1, questionId: 'question-1' },
    createdAt: new Date(),
  };
}

function speakingEvidence(
  jobId: string,
  dispatchStartedAt: Date,
  billableRequests: 0 | 1,
) {
  return storedMeteringEvidence({
    attribution: {
      organizationId,
      apiKeyId: KEY,
      actorId: ACTOR,
      operation: SPEAKING_OPERATION,
      environment: 'production',
    },
    requestId: jobId,
    billingBasis: 'response',
    usage: USAGE,
    models: [{ provider: 'provider-y', name: 'model-x' }],
    downstreamMs: 100,
    totalMs: 1_000,
    occurredAt: dispatchStartedAt,
    billableRequests,
  });
}

async function runningSpeakingJob() {
  const job = makeSpeakingJob();
  await speakingRepository.create(job);
  const now = new Date();
  const claimed = await speakingRepository.claim({
    jobId: job.jobId,
    now,
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    expireBefore: new Date(now.getTime() - 15 * 60_000),
  });
  expect(claimed?.status).toBe('running');
  const dispatchStartedAt = new Date();
  await expect(
    speakingRepository.markDispatchStarted(job.jobId, dispatchStartedAt),
  ).resolves.toBe(true);
  return { job, dispatchStartedAt };
}

describe('Speaking Unmetered result recovery (#510)', () => {
  it('recovers a succeeded job whose Metering handoff never ran, even after the reservation sweep', async () => {
    const { job, dispatchStartedAt } = await runningSpeakingJob();
    await expect(
      speakingRepository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: new Date(),
        meteringEvidence: speakingEvidence(job.jobId, dispatchStartedAt, 1),
      }),
    ).resolves.toBe(true);

    // The reservation sweep releases the held quota after its grace window.
    // (Backdated past the 11-minute guard: twice the 300s operation timeout
    // plus one minute.)
    await pool.query(
      `UPDATE speaking_grading_jobs SET completed_at = now() - INTERVAL '15 minutes' WHERE job_id = $1`,
      [job.jobId],
    );
    await expect(
      speakingRepository.releaseSettledQuotaReservations(new Date()),
    ).resolves.toBe(1);

    await expect(recovery.recover(new Date())).resolves.toBe(1);
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      request_id: job.jobId,
      billable_requests: 1,
      input_tokens: 10,
    });
    expect(rows[0]?.recovered_at).not.toBeNull();

    // The quota reconciler restores the counter from the recovered row.
    expect(
      await monthlyUsage.billableCount(
        organizationId,
        new Date(
          Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
        ),
        new Date(
          Date.UTC(
            new Date().getUTCFullYear(),
            new Date().getUTCMonth() + 1,
            1,
          ),
        ),
      ),
    ).toBe(1);
    const overwrites: QuotaCounterOverwriteRequest[] = [];
    const reconciler = new QuotaReconciliationService(
      new PostgresQuotaReconciliationRepository(client),
      {
        read: async () => 0,
        overwrite: async (request) => {
          overwrites.push(request);
        },
      },
    );
    await reconciler.reconcile();
    expect(overwrites).toContainEqual(
      expect.objectContaining({ organizationId, count: 1 }),
    );
  });

  it('a succeed that committed but lost its acknowledgement still recovers exactly once', async () => {
    const { job, dispatchStartedAt } = await runningSpeakingJob();
    await speakingRepository.succeed({
      jobId: job.jobId,
      result: RESULT,
      completedAt: new Date(),
      meteringEvidence: speakingEvidence(job.jobId, dispatchStartedAt, 1),
    });

    // The worker saw a rejection and tried to fail the job; the succeeded
    // row cannot move, and the evidence rode with the commit.
    await expect(
      speakingRepository.fail({
        jobId: job.jobId,
        error: { code: 'INTERNAL_ERROR', message: 'lost ack', retryable: true },
        completedAt: new Date(),
      }),
    ).resolves.toBe(false);
    const owned = await speakingRepository.findOwned(
      {
        organizationId,
        endUserId: ACTOR,
        environment: 'production',
      },
      job.jobId,
    );
    expect(owned?.status).toBe('succeeded');
    expect(owned?.result).toBeDefined();

    await pool.query(
      `UPDATE speaking_grading_jobs SET completed_at = now() - INTERVAL '15 minutes' WHERE job_id = $1`,
      [job.jobId],
    );
    await recovery.recover(new Date());
    await recovery.recover(new Date());
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.billable_requests).toBe(1);
  });

  it('records a late completion on a sweep-failed job as non-billable telemetry', async () => {
    const { job, dispatchStartedAt } = await runningSpeakingJob();

    // The worker pauses; the sweep interrupts the stale dispatch as failed.
    const interrupted = await speakingRepository.interruptStaleDispatches({
      startedBefore: new Date(Date.now() + 60_000),
      error: {
        code: 'DISPATCH_INTERRUPTED',
        message: 'dispatch interrupted',
        retryable: true,
      },
      completedAt: new Date(),
    });
    expect(interrupted.map((entry) => entry.jobId)).toContain(job.jobId);

    // The resumed worker's succeed writes nothing; it stores evidence on
    // the failed row instead.
    await expect(
      speakingRepository.succeed({
        jobId: job.jobId,
        result: RESULT,
        completedAt: new Date(),
        meteringEvidence: speakingEvidence(job.jobId, dispatchStartedAt, 1),
      }),
    ).resolves.toBe(false);
    await expect(
      speakingRepository.recordLateMeteringEvidence({
        jobId: job.jobId,
        meteringEvidence: speakingEvidence(job.jobId, dispatchStartedAt, 0),
      }),
    ).resolves.toBe(true);

    await pool.query(
      `UPDATE speaking_grading_jobs SET completed_at = now() - INTERVAL '15 minutes' WHERE job_id = $1`,
      [job.jobId],
    );
    await recovery.recover(new Date());

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      request_id: job.jobId,
      billable_requests: 0,
      metering_status: 'complete',
      input_tokens: 10,
    });
    expect(rows[0]?.recovered_at).not.toBeNull();
  });
});
