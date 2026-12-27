import { AppError } from '@/common/errors/app-error';
import { EMBED_SESSION_ATTEMPT_CREATE_OPERATION } from '@/modules/idempotency/public/idempotency-operation';
import type { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import {
  type EmbedSessionDbHarness,
  createEmbedSessionDbHarness,
  rawEmbedToken,
  seedGapFillingExercise,
} from '../../../support/writing/writing-embed-sessions-db.spec-support';

const ORG_MAIN = 'org_embed_attempts_db';
const ORG_OTHER = 'org_embed_attempts_db_other';
const USER_MAIN = 'learner_embed_attempts_db';
const USER_OTHER = 'learner_embed_attempts_db_other';
const EXERCISE_MAIN = '11111111-1111-4111-8111-111111111112';
const EXERCISE_SECOND = '22222222-2222-4222-8222-222222222212';
const EXERCISE_OTHER_USER = '33333333-3333-4333-8333-333333333312';
const EXERCISE_OTHER_ORG = '44444444-4444-4444-8444-444444444412';
const API_KEY_HASH = 'a'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1_000;

let harness: EmbedSessionDbHarness;

function submitInput(idempotencyKey: string, answer = 'right') {
  return {
    idempotencyKey,
    requestId: `req_${idempotencyKey.slice(0, 20)}`,
    signal: new AbortController().signal,
    deadlineAt: new Date(Date.now() + 10_000),
    timeoutMs: 10_000,
    body: { answers: { '1': answer } },
  };
}

async function openSession(
  service: WritingEmbedSessions,
  owner: {
    readonly environment: 'production' | 'sandbox';
    readonly organizationId: string;
    readonly endUserId: string;
  },
  exerciseId: string,
) {
  const opened = await service.create({
    owner,
    apiKeyHash: API_KEY_HASH,
    exerciseId,
  });
  const session = await service.find(rawEmbedToken(opened.iframe_url));
  if (session === undefined) throw new Error('created session was not found');
  return session;
}

beforeAll(() => {
  harness = createEmbedSessionDbHarness();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  const orgs = [ORG_MAIN, ORG_OTHER];
  for (const pool of [harness.production, harness.sandbox]) {
    await pool.query(
      'DELETE FROM idempotency_records WHERE organization_id = ANY($1)',
      [orgs],
    );
    await pool.query(
      'DELETE FROM writing_practice_attempts WHERE organization_id = ANY($1)',
      [orgs],
    );
    await pool.query(
      'DELETE FROM writing_embed_sessions WHERE organization_id = ANY($1)',
      [orgs],
    );
    await pool.query(
      'DELETE FROM writing_practice_exercises WHERE organization_id = ANY($1)',
      [orgs],
    );
  }
});

describe('Writing embed session attempts (real Production and Sandbox runtime databases)', () => {
  it.each(['production', 'sandbox'] as const)(
    'allows at most 20 concurrent session attempts in %s and releases refused reservations',
    async (environment) => {
      const owner = {
        environment,
        organizationId: ORG_MAIN,
        endUserId: USER_MAIN,
      };
      const pool = harness.poolFor(environment);
      await seedGapFillingExercise(pool, owner, EXERCISE_MAIN);
      const { service } = harness.stack(environment);
      const session = await openSession(service, owner, EXERCISE_MAIN);

      const results = await Promise.allSettled(
        Array.from({ length: 25 }, (_, index) =>
          service.submitAttempt(
            session,
            submitInput(`parallel-key-${environment}-${index}`),
          ),
        ),
      );
      const fulfilled = results.filter((item) => item.status === 'fulfilled');
      const rejected = results.filter((item) => item.status === 'rejected');

      expect(fulfilled).toHaveLength(20);
      expect(rejected).toHaveLength(5);
      for (const item of fulfilled) {
        expect(Object.keys(item.value).sort()).toEqual([
          'attempt_id',
          'completed_at',
          'exercise_id',
          'score',
          'server_receipt_time',
          'status',
        ]);
      }
      for (const item of rejected) {
        expect(item.reason).toBeInstanceOf(AppError);
        expect(item.reason).toMatchObject({
          code: 'RATE_LIMITED',
          httpStatus: 429,
        });
        const retryAfterMs = (item.reason as AppError).retryAfterMs;
        expect(retryAfterMs).toBeGreaterThan(0);
        expect(retryAfterMs).toBeLessThanOrEqual(DAY_MS);
      }

      const attemptCount = await pool.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM writing_practice_attempts WHERE exercise_id = $1 AND from_embed_session = true',
        [EXERCISE_MAIN],
      );
      expect(attemptCount.rows[0]?.count).toBe(20);
      const keyCount = await pool.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM idempotency_records WHERE organization_id = $1 AND operation = $2',
        [ORG_MAIN, EMBED_SESSION_ATTEMPT_CREATE_OPERATION],
      );
      expect(keyCount.rows[0]?.count).toBe(20);
    },
  );

  it('excludes replays and API-key attempts from the limit and isolates keys and marker visibility', async () => {
    const owner = {
      environment: 'production' as const,
      organizationId: ORG_MAIN,
      endUserId: USER_MAIN,
    };
    await seedGapFillingExercise(harness.production, owner, EXERCISE_MAIN);
    const { service, attemptRecorder, listAttempts } =
      harness.stack('production');
    const sessionA = await openSession(service, owner, EXERCISE_MAIN);
    const sessionB = await openSession(service, owner, EXERCISE_MAIN);

    const first = await service.submitAttempt(
      sessionA,
      submitInput('shared-key'),
    );
    const replay = await service.submitAttempt(
      sessionB,
      submitInput('shared-key'),
    );
    expect(replay).toEqual(first);

    const apiFirst = await attemptRecorder.execute({
      owner,
      exerciseId: EXERCISE_MAIN,
      ...submitInput('shared-key'),
    });
    expect(apiFirst.attempt_id).not.toBe(first.attempt_id);

    for (let index = 1; index < 20; index += 1) {
      await service.submitAttempt(
        sessionB,
        submitInput(`session-fill-${index}`),
      );
    }

    await expect(
      service.submitAttempt(sessionA, submitInput('session-over-limit')),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', httpStatus: 429 });
    await expect(
      service.submitAttempt(sessionB, submitInput('shared-key')),
    ).resolves.toEqual(first);
    await expect(
      attemptRecorder.execute({
        owner,
        exerciseId: EXERCISE_MAIN,
        ...submitInput('api-after-limit'),
      }),
    ).resolves.toMatchObject({ status: 'verified' });

    const counts = await harness.production.query<{
      from_embed_session: boolean;
      count: number;
    }>(
      'SELECT from_embed_session, COUNT(*)::int AS count FROM writing_practice_attempts WHERE exercise_id = $1 GROUP BY from_embed_session ORDER BY from_embed_session',
      [EXERCISE_MAIN],
    );
    expect(counts.rows).toEqual([
      { from_embed_session: false, count: 2 },
      { from_embed_session: true, count: 20 },
    ]);

    const history = await listAttempts.execute(owner, EXERCISE_MAIN, {});
    for (const attempt of history.attempts) {
      expect(attempt).not.toHaveProperty('from_embed_session');
      expect(attempt).not.toHaveProperty('fromEmbedSession');
    }
    const view = await service.learnerView(sessionA);
    for (const attempt of view.attempts) {
      expect(attempt).not.toHaveProperty('from_embed_session');
      expect(attempt).not.toHaveProperty('fromEmbedSession');
    }
  });

  it('reopens the window when the 20th newest attempt ages out, computes Retry-After, and releases invalid and limited keys', async () => {
    const owner = {
      environment: 'sandbox' as const,
      organizationId: ORG_MAIN,
      endUserId: USER_MAIN,
    };
    await seedGapFillingExercise(harness.sandbox, owner, EXERCISE_MAIN);
    const { service } = harness.stack('sandbox');
    const session = await openSession(service, owner, EXERCISE_MAIN);

    await expect(
      service.submitAttempt(session, {
        ...submitInput('invalid-then-valid'),
        body: { answers: { '99': 'right' } },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      service.submitAttempt(
        session,
        submitInput('invalid-then-valid', 'right'),
      ),
    ).resolves.toMatchObject({ status: 'verified' });

    for (let index = 1; index < 20; index += 1) {
      await service.submitAttempt(session, submitInput(`window-${index}`));
    }

    const ordered = await harness.sandbox.query<{ attempt_id: string }>(
      'SELECT attempt_id FROM writing_practice_attempts WHERE exercise_id = $1 AND from_embed_session = true ORDER BY server_receipt_time DESC, attempt_id DESC',
      [EXERCISE_MAIN],
    );
    const twentieth = ordered.rows[19]!.attempt_id;
    await harness.sandbox.query(
      "UPDATE writing_practice_attempts SET server_receipt_time = now() - interval '10 minutes' WHERE exercise_id = $1 AND attempt_id <> $2",
      [EXERCISE_MAIN, twentieth],
    );
    await harness.sandbox.query(
      "UPDATE writing_practice_attempts SET server_receipt_time = now() - interval '23 hours 59 minutes' WHERE attempt_id = $1",
      [twentieth],
    );

    let limitedError: unknown;
    try {
      await service.submitAttempt(session, submitInput('after-window-key'));
    } catch (caught: unknown) {
      limitedError = caught;
    }
    expect(limitedError).toBeInstanceOf(AppError);
    expect(limitedError).toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
    });
    const retryAfterMs = (limitedError as AppError).retryAfterMs;
    expect(retryAfterMs).toBeGreaterThan(0);
    expect(retryAfterMs).toBeLessThanOrEqual(120_000);

    await harness.sandbox.query(
      "UPDATE writing_practice_attempts SET server_receipt_time = now() - interval '24 hours 1 second' WHERE attempt_id = $1",
      [twentieth],
    );
    await expect(
      service.submitAttempt(session, submitInput('after-window-key')),
    ).resolves.toMatchObject({ status: 'verified' });
  });

  it('isolates limits across Organization, Environment, End-User, and exercise', async () => {
    const mainOwner = {
      environment: 'production' as const,
      organizationId: ORG_MAIN,
      endUserId: USER_MAIN,
    };
    const sandboxOwner = {
      environment: 'sandbox' as const,
      organizationId: ORG_MAIN,
      endUserId: USER_MAIN,
    };
    const otherUserOwner = {
      environment: 'production' as const,
      organizationId: ORG_MAIN,
      endUserId: USER_OTHER,
    };
    const otherOrgOwner = {
      environment: 'production' as const,
      organizationId: ORG_OTHER,
      endUserId: USER_MAIN,
    };

    await seedGapFillingExercise(harness.production, mainOwner, EXERCISE_MAIN);
    await seedGapFillingExercise(
      harness.production,
      mainOwner,
      EXERCISE_SECOND,
    );
    await seedGapFillingExercise(
      harness.production,
      otherUserOwner,
      EXERCISE_OTHER_USER,
    );
    await seedGapFillingExercise(
      harness.production,
      otherOrgOwner,
      EXERCISE_OTHER_ORG,
    );
    await seedGapFillingExercise(harness.sandbox, sandboxOwner, EXERCISE_MAIN);

    const prodStack = harness.stack('production');
    const sandboxStack = harness.stack('sandbox');
    const mainSession = await openSession(
      prodStack.service,
      mainOwner,
      EXERCISE_MAIN,
    );
    for (let index = 0; index < 20; index += 1) {
      await prodStack.service.submitAttempt(
        mainSession,
        submitInput(`iso-fill-${index}`),
      );
    }
    await expect(
      prodStack.service.submitAttempt(mainSession, submitInput('iso-blocked')),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });

    const secondExerciseSession = await openSession(
      prodStack.service,
      mainOwner,
      EXERCISE_SECOND,
    );
    const otherUserSession = await openSession(
      prodStack.service,
      otherUserOwner,
      EXERCISE_OTHER_USER,
    );
    const otherOrgSession = await openSession(
      prodStack.service,
      otherOrgOwner,
      EXERCISE_OTHER_ORG,
    );
    const sandboxSession = await openSession(
      sandboxStack.service,
      sandboxOwner,
      EXERCISE_MAIN,
    );

    await expect(
      prodStack.service.submitAttempt(
        secondExerciseSession,
        submitInput('iso-second-exercise'),
      ),
    ).resolves.toMatchObject({ exercise_id: EXERCISE_SECOND });
    await expect(
      prodStack.service.submitAttempt(
        otherUserSession,
        submitInput('iso-other-user'),
      ),
    ).resolves.toMatchObject({ exercise_id: EXERCISE_OTHER_USER });
    await expect(
      prodStack.service.submitAttempt(
        otherOrgSession,
        submitInput('iso-other-org'),
      ),
    ).resolves.toMatchObject({ exercise_id: EXERCISE_OTHER_ORG });
    await expect(
      sandboxStack.service.submitAttempt(
        sandboxSession,
        submitInput('iso-sandbox-env'),
      ),
    ).resolves.toMatchObject({ exercise_id: EXERCISE_MAIN });
  });

  it('returns UNAUTHORIZED without storing an attempt or idempotency row when the exercise is erased mid-call', async () => {
    const owner = {
      environment: 'production' as const,
      organizationId: ORG_MAIN,
      endUserId: USER_MAIN,
    };
    await seedGapFillingExercise(harness.production, owner, EXERCISE_MAIN);
    const { service } = harness.stack('production');
    const session = await openSession(service, owner, EXERCISE_MAIN);

    const deleter = await harness.production.connect();
    let committed = false;
    let submission:
      | Promise<
          | { status: 'fulfilled'; value: unknown }
          | { status: 'rejected'; reason: unknown }
        >
      | undefined;
    try {
      await deleter.query('BEGIN');
      const pidResult = await deleter.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      const deleterPid = pidResult.rows[0]?.pid;
      if (deleterPid === undefined) {
        throw new Error('pg_backend_pid returned no row');
      }
      await deleter.query(
        'DELETE FROM writing_practice_exercises WHERE exercise_id = $1',
        [EXERCISE_MAIN],
      );

      submission = service
        .submitAttempt(session, submitInput('erased-mid-call'))
        .then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason: unknown) => ({ status: 'rejected' as const, reason }),
        );

      const deadline = Date.now() + 10_000;
      let waitingOnLock = false;
      while (Date.now() < deadline) {
        const waiting = await harness.production.query<{ pid: number }>(
          `SELECT pid
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> $1
             AND wait_event_type = 'Lock'
             AND $1 = ANY(pg_blocking_pids(pid))`,
          [deleterPid],
        );
        if (waiting.rows.length > 0) {
          waitingOnLock = true;
          break;
        }
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      expect(waitingOnLock).toBe(true);

      await deleter.query('COMMIT');
      committed = true;

      const outcome = await submission;
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected') {
        throw new Error('expected submission to be rejected');
      }
      expect(outcome.reason).toBeInstanceOf(AppError);
      expect(outcome.reason).toMatchObject({
        code: 'UNAUTHORIZED',
        httpStatus: 401,
      });

      const attemptCount = await harness.production.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM writing_practice_attempts WHERE exercise_id = $1',
        [EXERCISE_MAIN],
      );
      expect(attemptCount.rows[0]?.count).toBe(0);
      const keyCount = await harness.production.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM idempotency_records WHERE organization_id = $1 AND operation = $2',
        [ORG_MAIN, EMBED_SESSION_ATTEMPT_CREATE_OPERATION],
      );
      expect(keyCount.rows[0]?.count).toBe(0);
    } finally {
      if (!committed) {
        await deleter.query('ROLLBACK').catch(() => undefined);
        await submission;
      }
      deleter.release();
    }
  });
});
