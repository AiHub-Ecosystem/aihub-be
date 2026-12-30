import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { releaseSandboxDispatchReservations } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import { meteringSnapshotFromResult } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import { IdempotencyService } from '@/modules/idempotency/application/idempotency-service';
import type { IdempotencyBackgroundLifecycle } from '@/modules/idempotency/application/idempotency-service.port';
import { PostgresIdempotencyRepository } from '@/modules/idempotency/infrastructure/postgres-idempotency.repository';
import type { QuotaCounterOverwriteRequest } from '@/modules/metering/quota/application/quota-counter.port';
import { QuotaReconciliationService } from '@/modules/metering/quota/application/quota-reconciliation';
import { PostgresMonthlyBillableUsage } from '@/modules/metering/quota/infrastructure/postgres-monthly-billable-usage';
import { PostgresQuotaReconciliationRepository } from '@/modules/metering/quota/infrastructure/postgres-quota-reconciliation.repository';
import { billBackgroundCompletion } from '@/modules/metering/usage-recording/application/background-completion-billing';
import { completeRequestMetering } from '@/modules/metering/usage-recording/application/metering-completion';
import type { MeteringEvidence } from '@/modules/metering/usage-recording/application/metering-evidence';
import {
  METERING_WRITE_TIMEOUT_MS,
  MeteringService,
} from '@/modules/metering/usage-recording/application/metering.service';
import type {
  UsageRecord,
  UsageRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import { storeMeteringEvidenceForRequest } from '@/modules/metering/usage-recording/application/recovery/stored-metering-evidence';
import { UnmeteredResultRecoveryService } from '@/modules/metering/usage-recording/application/recovery/unmetered-result-recovery';
import { PostgresUnmeteredResultRecoveryRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-unmetered-result-recovery.repository';
import { PostgresUsageActorAnonymizationRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage-actor-anonymization.repository';
import { PostgresUsageRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-usage.repository';
import { PostgresEndUserErasureRepository } from '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository';
import {
  ProcessSpeakingGradingJob,
  type ProcessSpeakingGradingJobDependencies,
} from '@/modules/speaking/grading-jobs/application/process-speaking-grading-job';
import type { NewSpeakingGradingJob } from '@/modules/speaking/grading-jobs/application/speaking-grading-job';
import { PostgresSpeakingGradingJobRepository } from '@/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository';

import { INERT_QUOTA_COUNTER } from '../../support/metering/metering.service.spec-support';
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
  new PostgresEndUserErasureRepository(client),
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

// A case that times out never reaches the `finally` in
// `withRefusedUsageInserts`; without this the trigger would refuse usage
// inserts for every later suite in the run-in-band lane (#2669).
afterEach(async () => {
  await dropRefusedUsageInsertTrigger();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  await pool.query(
    'TRUNCATE speaking_grading_jobs, idempotency_records, usage_records, billing_month_closures, end_user_erasure_workflows CASCADE',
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
  const snapshotEvidence = storeMeteringEvidenceForRequest({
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
  return (
    result: unknown,
    completion: 'foreground' | 'background_completion',
    completedAt: Date,
  ) =>
    snapshotEvidence(
      meteringSnapshotFromResult(result, completion, completedAt),
    );
}

async function executeWriting(input: {
  readonly requestId: string;
  readonly idempotencyKey?: string;
  /**
   * The work waits for this before it returns, so it can finish after the
   * response deadline.
   */
  readonly workGate?: Promise<unknown>;
  readonly responseDeadlineMs?: number;
  readonly backgroundLifecycle?: IdempotencyBackgroundLifecycle;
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
      ...(input.backgroundLifecycle === undefined
        ? {}
        : { backgroundLifecycle: input.backgroundLifecycle }),
    },
    async () => {
      input.calls.count += 1;
      await input.workGate;
      return workResult;
    },
    (value) => value as WritingResult,
  );
  return execution.result;
}

/**
 * The response deadline a background case waits out. It leaves the key claim
 * that runs before the work room on a slow runner: a claim past the deadline
 * answers the timeout without starting the work, and nothing completes in the
 * background (#2669).
 */
const BACKGROUND_RESPONSE_DEADLINE_MS = 1_000;

/**
 * Holds the work until the response deadline has moved it to the background,
 * so the case never depends on how long the work takes against the deadline.
 */
function heldUntilBackground(
  lifecycle: Partial<IdempotencyBackgroundLifecycle> = {},
): {
  readonly workGate: Promise<unknown>;
  readonly backgroundLifecycle: IdempotencyBackgroundLifecycle;
} {
  const background = Promise.withResolvers<undefined>();
  return {
    workGate: background.promise,
    backgroundLifecycle: {
      settled: () => undefined,
      completed: async () => undefined,
      ...lifecycle,
      started: () => {
        background.resolve(undefined);
        lifecycle.started?.();
      },
    },
  };
}

/** Bounds a wait inside a helper whose cleanup must run if the wait never ends. */
async function within<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error(`${what} within ${ms} ms`));
    timer = setTimeout(fail, ms); // real-timer-ok: bounds a wall-clock background completion so the caller's cleanup still runs
  });
  try {
    // real-timer-ok: the race ends at the bound above if the promise never settles
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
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

const DELAYED_USAGE_INSERT_MS = METERING_WRITE_TIMEOUT_MS + 100;

function delayedUsageRepository() {
  const writes: Promise<void>[] = [];
  const repository: UsageRepositoryPort = {
    insert: (record) => {
      const write = (async () => {
        // real-timer-ok: prove the spec does not assume the 100 ms metering deadline
        await new Promise((resolve) =>
          setTimeout(resolve, DELAYED_USAGE_INSERT_MS),
        );
        await usageRepository.insert(record);
      })();
      writes.push(write);
      return write;
    },
  };
  return {
    repository,
    async waitForWrites(): Promise<void> {
      await Promise.all(writes);
    },
  };
}

describe('Unmetered result recovery (#510)', () => {
  it('recovers the original row after a transient finalization failure, without another dispatch', async () => {
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    await executeWriting({ requestId, calls });
    expect(calls.count).toBe(1);

    // The normal finalization write is lost (transient insert failure).
    const failingFinalizer = new MeteringService(
      {
        insert: async () => {
          throw new Error('transient database failure');
        },
      },
      undefined,
      INERT_QUOTA_COUNTER,
    );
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
    const delayed = delayedUsageRepository();
    await new MeteringService(
      delayed.repository,
      undefined,
      INERT_QUOTA_COUNTER,
    ).finalize({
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
    // finalize stops waiting at METERING_WRITE_TIMEOUT_MS while the insert
    // carries on, so the row read below must wait for the write itself.
    await delayed.waitForWrites();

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
        ...heldUntilBackground(),
        responseDeadlineMs: BACKGROUND_RESPONSE_DEADLINE_MS,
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

  it('a month closed for another operation is still closed for this Organization', async () => {
    // ADR-0097/ADR-0151: a close stores per-operation lines but closes the
    // Organization's month with all of its operations or not at all, so a
    // closure row for a different operation still blocks the sweep here.
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    await executeWriting({ requestId, calls });
    await pool.query(
      `INSERT INTO billing_month_closures
         (organization_id, billing_month, operation, billable_requests,
          adjustment_requests, total_requests, closed_by)
       VALUES ($1, date_trunc('month', now())::date, $2, 0, 0, 0, 'operator')`,
      [organizationId, SPEAKING_OPERATION],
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

function speakingWorker(input: {
  readonly repository?: ProcessSpeakingGradingJobDependencies['repository'];
  readonly finalizer?: ProcessSpeakingGradingJobDependencies['finalizer'];
  readonly duringDispatch?: () => Promise<void>;
  readonly calls: { count: number };
}): ProcessSpeakingGradingJob {
  const dependencies = {
    repository: input.repository ?? speakingRepository,
    queue: { enqueue: async () => undefined },
    audioRepository: {
      findUpload: async () => ({
        kind: 'asset' as const,
        asset: {
          environment: 'production',
          retentionExpiresAt: new Date(Date.now() + 3_600_000),
          objectKey: 'audio/test.wav',
          contentType: 'audio/wav',
        },
      }),
    },
    audioStorage: {
      readObject: async () => new Uint8Array([1, 2, 3]),
    },
    concurrencyLimiter: {
      acquire: async () => ({
        allowed: true as const,
        lease: { release: async () => undefined },
      }),
    },
    orchestrator: {
      execute: async (command: {
        onBeforeDownstreamSend?: () => Promise<void>;
      }) => {
        input.calls.count += 1;
        await command.onBeforeDownstreamSend?.();
        await input.duringDispatch?.();
        return {
          data: RESULT,
          downstreamMs: 100,
          usage: USAGE,
          models: [{ provider: 'provider-y', name: 'model-x' }],
          aiProcessingMs: 90,
        };
      },
    },
    finalizer:
      input.finalizer ??
      new MeteringService(usageRepository, undefined, INERT_QUOTA_COUNTER),
    meteringTelemetry: { recordWorkerDispatch: () => undefined },
    recordOutcome: () => undefined,
    sandboxBudget: { release: async () => undefined },
  } as unknown as ProcessSpeakingGradingJobDependencies;
  return new ProcessSpeakingGradingJob(dependencies);
}

function speakingOwner(job: NewSpeakingGradingJob) {
  return {
    organizationId: job.organizationId,
    endUserId: ACTOR,
    environment: 'production' as const,
  };
}

async function storedEvidenceBillable(
  jobId: string,
): Promise<string | undefined> {
  const stored = await pool.query<{ billable: string | null }>(
    `SELECT metering_evidence->>'billableRequests' AS billable
     FROM speaking_grading_jobs WHERE job_id = $1`,
    [jobId],
  );
  return stored.rows[0]?.billable ?? undefined;
}

async function backdateSpeakingJob(jobId: string): Promise<void> {
  // Past the 11-minute guard: twice the 300s operation timeout plus one minute.
  await pool.query(
    `UPDATE speaking_grading_jobs SET completed_at = now() - INTERVAL '15 minutes' WHERE job_id = $1`,
    [jobId],
  );
}

/** PostgreSQL itself refuses every usage insert while the callback runs. */
async function withRefusedUsageInserts(run: () => Promise<void>) {
  await pool.query(`
    CREATE FUNCTION refuse_usage_insert() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'usage insert refused'; END $$;
    CREATE TRIGGER refuse_usage_insert BEFORE INSERT ON usage_records
    FOR EACH ROW EXECUTE FUNCTION refuse_usage_insert();
  `);
  try {
    await run();
  } finally {
    await dropRefusedUsageInsertTrigger();
  }
}

async function dropRefusedUsageInsertTrigger(): Promise<void> {
  await pool.query(`
    DROP TRIGGER IF EXISTS refuse_usage_insert ON usage_records;
    DROP FUNCTION IF EXISTS refuse_usage_insert();
  `);
}

describe('evidence is settled only by a durable usage row (#945)', () => {
  const metering = new MeteringService(
    usageRepository,
    undefined,
    INERT_QUOTA_COUNTER,
  );

  function requestEvidence(
    overrides: Partial<MeteringEvidence> = {},
  ): MeteringEvidence {
    return {
      operation: OPERATION,
      organizationId,
      apiKeyId: KEY,
      environment: 'production',
      actorId: ACTOR,
      modelCalled: true,
      usage: USAGE,
      settled: false,
      ...overrides,
    };
  }

  it('keeps the original recoverable after a refused insert, beside a settled replay', async () => {
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    const replayId = `req_${ulid()}`;
    const idempotencyKey = `key-${requestId}`;
    const success = {
      outcome: 'success',
      httpStatus: 200,
      totalMs: 100,
    } as const;
    await executeWriting({ requestId, idempotencyKey, calls });

    const original = requestEvidence();
    await withRefusedUsageInserts(async () => {
      await completeRequestMetering(original, metering, {
        ...success,
        requestId,
      });
    });
    expect(original.settled).toBe(false);
    expect(await usageRows()).toHaveLength(0);

    await executeWriting({ requestId: replayId, idempotencyKey, calls });
    const replay = requestEvidence({ idempotentReplay: true });
    const delayed = delayedUsageRepository();
    const delayedMetering = new MeteringService(
      delayed.repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );
    await completeRequestMetering(replay, delayedMetering, {
      ...success,
      requestId: replayId,
    });
    await delayed.waitForWrites();
    // The delayed finalize returned timeout, so evidence is still unsettled.
    // Now that the row is durable, a retry confirms it through the normal
    // finalizer and preserves the settled assertion without a timing race.
    await completeRequestMetering(replay, metering, {
      ...success,
      requestId: replayId,
    });
    expect(replay.settled).toBe(true);
    expect(original.settled).toBe(false);

    // Both recovery routes run: the caller's retry and the durable sweep.
    await completeRequestMetering(original, metering, {
      ...success,
      requestId,
    });
    await backdateIdempotency(requestId, '10 minutes');
    await recovery.recover(new Date());

    expect(original.settled).toBe(true);
    expect(calls.count).toBe(1);
    const rows = await usageRows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.request_id === requestId)).toMatchObject({
      billable_requests: 1,
      input_tokens: 10,
      recovered_at: null,
    });
    expect(rows.find((row) => row.request_id === replayId)).toMatchObject({
      billable_requests: 0,
    });
  });

  it('leaves a background charge unsettled after a refused insert, and the sweep writes it once', async () => {
    const calls = { count: 0 };
    const requestId = `req_${ulid()}`;
    const evidence = requestEvidence();
    const receivedAt = new Date();
    const billed = Promise.withResolvers<unknown>();
    const lifecycle = billBackgroundCompletion({
      requestId,
      receivedAt,
      evidence,
      finalizer: metering,
    });

    await withRefusedUsageInserts(async () => {
      await expect(
        executeWriting({
          requestId,
          calls,
          ...heldUntilBackground({
            completed: async () => {
              try {
                billed.resolve(await lifecycle?.completed?.());
              } catch (error) {
                billed.resolve(error);
              }
            },
          }),
          responseDeadlineMs: BACKGROUND_RESPONSE_DEADLINE_MS,
        }),
      ).rejects.toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });
      await expect(
        within(billed.promise, 10_000, 'the background charge did not finish'),
      ).resolves.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
    });
    expect(evidence.settled).toBe(false);
    expect(await usageRows()).toHaveLength(0);

    await backdateIdempotency(requestId, '10 minutes');
    await recovery.recover(new Date());
    await recovery.recover(new Date());

    expect(calls.count).toBe(1);
    expect(await usageRows()).toMatchObject([
      {
        request_id: `${requestId}:background`,
        billable_requests: 1,
        billing_basis: 'background_completion',
      },
    ]);
  });
});

describe('recovery of a subject under erasure (#2494)', () => {
  const erasures = new PostgresEndUserErasureRepository(client);
  const anonymization = new PostgresUsageActorAnonymizationRepository(client);

  async function finishedJobWithLostUsage(endUserId: string): Promise<string> {
    const job = { ...makeSpeakingJob(), endUserId };
    await speakingRepository.create(job);
    await speakingWorker({
      calls: { count: 0 },
      finalizer: {
        finalize: async () => {
          throw new Error('metering handoff lost');
        },
        recordUndeliveredResponse: async () => undefined,
      },
    }).execute({ environment: 'production' });
    await backdateSpeakingJob(job.jobId);
    return job.jobId;
  }

  it('bills a finished job without bringing the erased actor back', async () => {
    const erasedJob = await finishedJobWithLostUsage(ACTOR);
    const otherJob = await finishedJobWithLostUsage('student_2');
    const subject = { organizationId, endUserId: ACTOR };
    await erasures.start({
      ...subject,
      reason: 'recovery-proof',
      requestedBy: 'operator',
    });

    // The usage step may run: the finished job is no longer live, and its row
    // stays until the Speaking provider step has a contract (#288).
    await expect(speakingRepository.countLiveByEndUser(subject)).resolves.toBe(
      0,
    );
    await expect(
      anonymization.eraseActorBatch(subject, 10),
    ).resolves.toMatchObject({ pending: 0 });

    await expect(recovery.recover(new Date())).resolves.toBe(2);

    const rows = await pool.query(
      `SELECT request_id, actor_id, billable_requests
       FROM usage_records ORDER BY actor_id NULLS FIRST`,
    );
    expect(rows.rows).toEqual([
      { request_id: erasedJob, actor_id: null, billable_requests: 1 },
      { request_id: otherJob, actor_id: 'student_2', billable_requests: 1 },
    ]);
  });
});

describe('usage erasure while a worker finishes its job (#2259)', () => {
  it('keeps a finished job live until its worker has written the usage row', async () => {
    const subject = { organizationId, endUserId: ACTOR };
    const anonymization = new PostgresUsageActorAnonymizationRepository(client);
    const job = makeSpeakingJob();
    await speakingRepository.create(job);
    const delayed = delayedUsageRepository();
    const metering = new MeteringService(
      delayed.repository,
      undefined,
      INERT_QUOTA_COUNTER,
    );
    const beforeUsageWrite: unknown[] = [];

    await speakingWorker({
      calls: { count: 0 },
      finalizer: {
        finalize: async (input) => {
          const stored = await pool.query<{ status: string }>(
            'SELECT status FROM speaking_grading_jobs WHERE job_id = $1',
            [job.jobId],
          );
          beforeUsageWrite.push({
            status: stored.rows[0]?.status,
            live: await speakingRepository.countLiveByEndUser(subject),
          });
          return metering.finalize(input);
        },
        recordUndeliveredResponse: async () => undefined,
      },
    }).execute({ environment: 'production' });
    await delayed.waitForWrites();

    // The usage step runs only at zero live jobs, so it waits here.
    expect(beforeUsageWrite).toEqual([{ status: 'succeeded', live: 1 }]);

    await backdateSpeakingJob(job.jobId);
    await expect(speakingRepository.countLiveByEndUser(subject)).resolves.toBe(
      0,
    );
    await expect(anonymization.eraseActorBatch(subject, 10)).resolves.toEqual({
      erased: 1,
      pending: 0,
    });
  });

  it('keeps an interrupted job live while its worker may still write', async () => {
    const subject = { organizationId, endUserId: ACTOR };
    const job = makeSpeakingJob();
    await speakingRepository.create(job);
    await pool.query(
      `UPDATE speaking_grading_jobs
       SET status = 'failed', completed_at = now(),
           error_code = 'DISPATCH_INTERRUPTED', error_message = 'interrupted',
           error_retryable = true
       WHERE job_id = $1`,
      [job.jobId],
    );

    await expect(speakingRepository.countLiveByEndUser(subject)).resolves.toBe(
      1,
    );
  });
});

describe('Speaking Unmetered result recovery (#510)', () => {
  it('recovers a succeeded job whose Metering handoff never ran, even after the reservation sweep', async () => {
    const calls = { count: 0 };
    const job = makeSpeakingJob();
    await speakingRepository.create(job);
    const worker = speakingWorker({
      calls,
      finalizer: {
        finalize: async () => {
          throw new Error('metering handoff lost');
        },
        recordUndeliveredResponse: async () => undefined,
      },
    });

    await worker.execute({ environment: 'production' });

    expect(calls.count).toBe(1);
    const owned = await speakingRepository.findOwned(
      speakingOwner(job),
      job.jobId,
    );
    expect(owned?.status).toBe('succeeded');
    expect(await storedEvidenceBillable(job.jobId)).toBe('1');
    expect(await usageRows()).toHaveLength(0);

    // The reservation sweep releases the held quota after its grace window.
    await backdateSpeakingJob(job.jobId);
    await expect(
      speakingRepository.releaseSettledQuotaReservations(new Date()),
    ).resolves.toBe(1);

    await expect(recovery.recover(new Date())).resolves.toBe(1);
    expect(calls.count).toBe(1);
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
    const calls = { count: 0 };
    const job = makeSpeakingJob();
    await speakingRepository.create(job);
    const ackLostRepository: ProcessSpeakingGradingJobDependencies['repository'] =
      {
        claimNext: (input) => speakingRepository.claimNext(input),
        returnToQueue: (jobId) => speakingRepository.returnToQueue(jobId),
        markDispatchStarted: (jobId, now) =>
          speakingRepository.markDispatchStarted(jobId, now),
        findOwned: (owner, jobId) => speakingRepository.findOwned(owner, jobId),
        succeed: async (input) => {
          const settled = await speakingRepository.succeed(input);
          if (settled) throw new Error('acknowledgement lost');
          return settled;
        },
        recordLateMeteringEvidence: (input) =>
          speakingRepository.recordLateMeteringEvidence(input),
        releaseQuotaReservation: (jobId) =>
          speakingRepository.releaseQuotaReservation(jobId),
        settleQuotaReservation: (input) =>
          speakingRepository.settleQuotaReservation(input),
        fail: (input) => speakingRepository.fail(input),
      };
    const worker = speakingWorker({ calls, repository: ackLostRepository });

    await worker.execute({ environment: 'production' });

    expect(calls.count).toBe(1);
    const owned = await speakingRepository.findOwned(
      speakingOwner(job),
      job.jobId,
    );
    expect(owned?.status).toBe('succeeded');
    expect(owned?.result).toBeDefined();
    expect(await storedEvidenceBillable(job.jobId)).toBe('1');
    expect(await usageRows()).toHaveLength(0);

    await backdateSpeakingJob(job.jobId);
    await recovery.recover(new Date());
    await recovery.recover(new Date());
    expect(calls.count).toBe(1);
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.billable_requests).toBe(1);
  });

  it('records a late completion on a sweep-failed job as non-billable telemetry', async () => {
    const calls = { count: 0 };
    const job = makeSpeakingJob();
    await speakingRepository.create(job);
    const worker = speakingWorker({
      calls,
      duringDispatch: async () => {
        // The worker pauses mid-dispatch; the sweep interrupts the stale
        // dispatch and ends the job as failed.
        await speakingRepository.interruptStaleDispatches({
          startedBefore: new Date(Date.now() + 60_000),
          error: {
            code: 'DISPATCH_INTERRUPTED',
            message: 'dispatch interrupted',
            retryable: true,
          },
          completedAt: new Date(),
        });
      },
    });

    await worker.execute({ environment: 'production' });

    expect(calls.count).toBe(1);
    const owned = await speakingRepository.findOwned(
      speakingOwner(job),
      job.jobId,
    );
    expect(owned?.status).toBe('failed');
    expect(await storedEvidenceBillable(job.jobId)).toBe('0');
    expect(await usageRows()).toHaveLength(0);

    // Fresh late evidence is inside the guard measured from when it was
    // stored, so the sweep leaves it alone until the guard passes.
    await expect(recovery.recover(new Date())).resolves.toBe(0);
    expect(await usageRows()).toHaveLength(0);

    await backdateSpeakingJob(job.jobId);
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
