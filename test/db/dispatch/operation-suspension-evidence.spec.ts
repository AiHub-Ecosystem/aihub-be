import { ulid } from 'ulid';

import { PostgresOperationSuspension } from '@/modules/gateway/admission/infrastructure/operation-suspension/postgres-operation-suspension';
import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';
import { createTestPool, testDatabaseUrl } from '../shared/database';
import { createPostgresMeteringClient } from '../shared/fixtures/postgres-metering.fixture-client';

describe('operation suspension dispatch evidence', () => {
  const pool = createTestPool();
  const client = createPostgresMeteringClient(testDatabaseUrl());
  const operation = 'writing.v2.micro-exercises.grade' as const;
  const environment = 'sandbox' as const;
  const organizationId = `org_operation_suspension_${ulid()}`;
  const attemptIds: string[] = [];

  afterAll(async () => {
    await pool.query(
      'DELETE FROM dispatch_attempts WHERE attempt_id = ANY($1::uuid[])',
      [attemptIds],
    );
    await pool.query(
      'DELETE FROM operation_suspensions WHERE operation = $1 AND environment = $2',
      [operation, environment],
    );
    await client.close?.();
    await pool.end();
  });

  it('keeps writer suspension and unresolved attempts durable across the drain read', async () => {
    await pool.query(
      `INSERT INTO operation_suspensions
         (operation, environment, suspended, revision, updated_at)
       VALUES ($1, $2, true, 1, clock_timestamp())
       ON CONFLICT (operation, environment) DO UPDATE
       SET suspended = true, revision = operation_suspensions.revision + 1,
           updated_at = clock_timestamp()`,
      [operation, environment],
    );

    const suspension = new PostgresOperationSuspension(client);
    const attempts = new PostgresDispatchAttemptRepository(client);
    await expect(
      suspension.getSnapshot(operation, environment),
    ).resolves.toMatchObject({
      suspended: true,
    });

    const firstAttempt = await attempts.beginAttempt({
      requestId: `req_${ulid()}`,
      organizationId,
      operation,
      environment,
      operationTimeoutMs: 60_000,
    });
    attemptIds.push(firstAttempt);
    expect(
      await attempts.getPotentiallySendingCount(operation, environment),
    ).toBe(1);

    await attempts.recordOutcome(
      organizationId,
      firstAttempt,
      'not_dispatched',
    );
    expect(
      await attempts.getPotentiallySendingCount(operation, environment),
    ).toBe(0);

    const ambiguousAttempt = await attempts.beginAttempt({
      requestId: `req_${ulid()}`,
      organizationId,
      operation,
      environment,
      operationTimeoutMs: 60_000,
    });
    attemptIds.push(ambiguousAttempt);
    await attempts.recordOutcome(
      organizationId,
      ambiguousAttempt,
      'outcome_unknown',
    );
    expect(
      await attempts.getPotentiallySendingCount(operation, environment),
    ).toBe(1);
  }, 30_000);
});
