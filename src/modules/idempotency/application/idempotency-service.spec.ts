import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  FakeRepository,
  input,
} from '../../../../test/support/idempotency/idempotency-service.spec-support';
import {
  IDEMPOTENCY_RETENTION_MS,
  IN_FLIGHT_RETRY_AFTER_MS,
  IdempotencyService,
} from './idempotency-service';

describe('IdempotencyService', () => {
  it('stores the practice-session replay owner without changing key scope or leaking it into the result', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository, () => 1_000);
    const result = { data: { exercise: [] } };

    await expect(
      service.execute(
        {
          ...input(),
          operation: 'writing.v2.practice-sessions.micro-exercises.create',
          deadlineAt: new Date(1_050),
        },
        async () => result,
        () => result,
      ),
    ).resolves.toEqual({ result, replay: false });

    expect(repository.completed).toHaveLength(1);
    expect(repository.completed[0]).toMatchObject({
      actorScope: '',
      responseBody: { ...result, end_user_id: 'user_1' },
    });
  });

  it('stores metering evidence with the completed result in the same call (#510)', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository, () => 1_700);
    const result = {
      data: { score: 7 },
      downstreamMs: 80,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      models: [{ provider: 'provider-y', name: 'model-x' }],
      aiProcessingMs: 70,
    };
    const snapshots: unknown[] = [];

    await service.execute(
      {
        ...input('req_evidence'),
        deadlineAt: new Date(1_750),
        storeMeteringEvidence: (stored, completion, completedAt) => {
          snapshots.push({ stored, completion, completedAt });
          return { requestId: completion };
        },
      },
      async () => result,
      () => result,
    );

    expect(snapshots).toEqual([
      {
        stored: result,
        completion: 'foreground',
        completedAt: new Date(1_700),
      },
    ]);
    expect(repository.completed[0]?.meteringEvidence).toEqual({
      requestId: 'foreground',
    });
  });

  it('records the End-User ID for a gateway reservation and none for a management one', async () => {
    const gateway = new FakeRepository();
    await new IdempotencyService(gateway, () => 1_000).execute(
      { ...input('req_gateway'), deadlineAt: new Date(1_050) },
      async () => ({ ok: true }),
      () => ({ ok: true }),
    );
    expect(gateway.reserved[0]?.endUserId).toBe('user_1');

    const management = new FakeRepository();
    const { environment: _environment, ...managementInput } =
      input('req_management');
    await new IdempotencyService(management, () => 1_000).execute(
      {
        ...managementInput,
        scope: 'management',
        operation: 'organizations.create',
        deadlineAt: new Date(1_050),
      },
      async () => ({ ok: true }),
      () => ({ ok: true }),
    );
    expect(management.reserved[0]).not.toHaveProperty('endUserId');
  });

  it('fails completion instead of storing a result when the evidence snapshot throws', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository, () => 1_700);
    const result = { data: { score: 7 } };

    await expect(
      service.execute(
        {
          ...input('req_evidence_throws'),
          deadlineAt: new Date(1_750),
          storeMeteringEvidence: () => {
            throw new Error('snapshot failed');
          },
        },
        async () => result,
        () => result,
      ),
    ).rejects.toThrow('snapshot failed');

    expect(repository.completed).toHaveLength(0);
  });

  it('checks for an exact completed gateway replay without reserving or changing the record', async () => {
    const repository = new FakeRepository();
    repository.completedMatch = {
      responseStatus: 200,
      responseBody: { result: 'stored' },
    };
    const service = new IdempotencyService(repository, () => 1_000);

    await expect(
      service.findCompletedReplay({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        environment: 'production',
        actorId: 'user_1',
        idempotencyKey: 'grade-1',
        requestBody: { answer: 'hello' },
      }),
    ).resolves.toEqual({
      responseStatus: 200,
      responseBody: { result: 'stored' },
    });

    expect(repository.completedMatchInputs).toHaveLength(1);
    expect(repository.completedMatchInputs[0]).toMatchObject({
      organizationId: 'org_acme',
      operation: 'writing.task1.grade',
      actorScope: '',
      idempotencyKey: 'grade-1',
    });
    expect(repository.completedMatchInputs[0]?.fingerprintHex).toMatch(
      /^[a-f0-9]{64}$/,
    );
    expect(repository.reserved).toEqual([]);
  });

  it('keeps Sandbox and Production replays independent in both directions (#2402)', async () => {
    const repository = new InMemoryIdempotencyRepository(() => 1_000);
    const service = new IdempotencyService(repository, () => 1_000);
    const decode = (value: unknown) => {
      if (!isRecord(value) || typeof value['env'] !== 'string') {
        throw new Error('invalid replay shape');
      }
      return { env: value['env'] };
    };

    // Sandbox first, then Production with the same key, actorId, and body.
    await expect(
      service.execute(
        {
          ...input('req_sbx_1'),
          environment: 'sandbox',
          idempotencyKey: 'shared-key-1',
          deadlineAt: new Date(1_050),
        },
        async () => ({ env: 'sandbox-result' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'sandbox-result' }, replay: false });

    await expect(
      service.execute(
        {
          ...input('req_prod_1'),
          environment: 'production',
          idempotencyKey: 'shared-key-1',
          deadlineAt: new Date(1_050),
        },
        async () => ({ env: 'production-result' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'production-result' }, replay: false });

    // Reverse direction: Production first, then Sandbox.
    await expect(
      service.execute(
        {
          ...input('req_prod_2'),
          environment: 'production',
          idempotencyKey: 'shared-key-2',
          deadlineAt: new Date(1_050),
        },
        async () => ({ env: 'production-first' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'production-first' }, replay: false });

    await expect(
      service.execute(
        {
          ...input('req_sbx_2'),
          environment: 'sandbox',
          idempotencyKey: 'shared-key-2',
          deadlineAt: new Date(1_050),
        },
        async () => ({ env: 'sandbox-second' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'sandbox-second' }, replay: false });

    // Same-environment replays still return their own stored result.
    await expect(
      service.execute(
        {
          ...input('req_sbx_replay'),
          environment: 'sandbox',
          idempotencyKey: 'shared-key-1',
          deadlineAt: new Date(1_050),
        },
        async () => ({ env: 'must-not-run' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'sandbox-result' }, replay: true });

    // Completed-replay lookup agrees with reserve: misses across environments.
    await expect(
      service.findCompletedReplay({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        environment: 'sandbox',
        actorId: 'user_1',
        idempotencyKey: 'shared-key-1',
        requestBody: { answer: 'hello' },
      }),
    ).resolves.toEqual({
      responseStatus: 200,
      responseBody: { env: 'sandbox-result' },
    });

    await expect(
      service.findCompletedReplay({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        environment: 'production',
        actorId: 'user_1',
        idempotencyKey: 'shared-key-1',
        requestBody: { answer: 'hello' },
      }),
    ).resolves.toEqual({
      responseStatus: 200,
      responseBody: { env: 'production-result' },
    });
    await expect(
      service.execute(
        {
          ...input('req_sbx_only'),
          environment: 'sandbox',
          idempotencyKey: 'sbx-only-key',
          deadlineAt: new Date(1_050),
        },
        async () => ({ env: 'sandbox-only' }),
        decode,
      ),
    ).resolves.toEqual({ result: { env: 'sandbox-only' }, replay: false });
    await expect(
      service.findCompletedReplay({
        organizationId: 'org_acme',
        operation: 'writing.task1.grade',
        environment: 'production',
        actorId: 'user_1',
        idempotencyKey: 'sbx-only-key',
        requestBody: { answer: 'hello' },
      }),
    ).resolves.toBeUndefined();
  });

  it('drops the subject stamp from a completed replay body', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository, () => 1_000);
    repository.completedMatch = {
      responseStatus: 200,
      responseBody: { value: 'graded', end_user_id: 'user_1' },
    };

    await expect(
      service.findCompletedReplay({
        organizationId: 'org_acme',
        operation: 'writing.v2.practice-sessions.micro-exercises.create',
        environment: 'sandbox',
        actorId: 'user_1',
        idempotencyKey: 'shared-key-1',
        requestBody: { answer: 'hello' },
      }),
    ).resolves.toEqual({
      responseStatus: 200,
      responseBody: { value: 'graded' },
    });
  });

  it('completes a first attempt and replays the stored result without running work again', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository, () => 1_000);
    const work = jest.fn(async () => ({ value: 'graded' }));

    const first = await service.execute(
      { ...input(), deadlineAt: new Date(1_050) },
      work,
      (value) => {
        if (
          !isRecord(value) ||
          !('value' in value) ||
          typeof value['value'] !== 'string'
        ) {
          throw new Error('invalid replay');
        }
        return { value: value['value'] };
      },
    );
    repository.nextReservations.push({
      kind: 'replay',
      responseStatus: 200,
      responseBody: { value: 'graded' },
    });
    const replay = await service.execute(input('req_2'), work, (value) => {
      if (
        !isRecord(value) ||
        !('value' in value) ||
        typeof value['value'] !== 'string'
      ) {
        throw new Error('invalid replay');
      }
      return { value: value['value'] };
    });

    expect(first).toEqual({ result: { value: 'graded' }, replay: false });
    expect(replay).toEqual({ result: { value: 'graded' }, replay: true });
    expect(work).toHaveBeenCalledTimes(1);
    expect(repository.completed).toHaveLength(1);
    expect(repository.reserved[0]?.expiresAt.getTime()).toBe(
      1_000 + IDEMPOTENCY_RETENTION_MS,
    );
  });

  it('runs duplicate admission before returning fingerprint and pending conflicts', async () => {
    const repository = new FakeRepository();
    repository.nextReservations.push(
      { kind: 'conflict', reason: 'fingerprint' },
      { kind: 'conflict', reason: 'pending' },
    );
    const service = new IdempotencyService(repository);
    const beforeDuplicate = jest.fn(async () => undefined);

    await expect(
      service.execute(
        { ...input(), beforeDuplicate },
        async () => ({ value: 'unused' }),
        () => ({ value: 'unused' }),
      ),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      httpStatus: 409,
      retryable: false,
      retryAfterMs: undefined,
    });
    await expect(
      service.execute(
        { ...input(), beforeDuplicate },
        async () => ({ value: 'unused' }),
        () => ({ value: 'unused' }),
      ),
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      httpStatus: 409,
      retryable: true,
    });

    expect(beforeDuplicate).toHaveBeenCalledTimes(2);
  });

  it('tells callers refused while the same request runs different instants within the jitter range', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);

    const hints: unknown[] = [];
    for (let index = 0; index < 20; index += 1) {
      repository.nextReservations.push({ kind: 'conflict', reason: 'pending' });
      const refusal = await service
        .execute(
          input(),
          async () => ({ value: 'unused' }),
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      hints.push(refusal instanceof AppError ? refusal.retryAfterMs : -1);
    }

    expect(new Set(hints).size).toBeGreaterThan(1);
    for (const hint of hints) {
      expect(hint).toBeGreaterThanOrEqual(IN_FLIGHT_RETRY_AFTER_MS);
      expect(hint).toBeLessThan(IN_FLIGHT_RETRY_AFTER_MS + 1_000);
    }
  });

  it('deletes the reservation for a client error and keeps retryable failures failed', async () => {
    const repository = new FakeRepository();
    repository.nextReservations.push(
      { kind: 'claimed', requestId: 'req_client' },
      { kind: 'claimed', requestId: 'req_retryable' },
      { kind: 'claimed', requestId: 'req_retryable_again' },
    );
    const service = new IdempotencyService(repository);
    const clientError = new AppError({
      code: 'INVALID_REQUEST',
      message: 'invalid',
      retryable: false,
    });
    const downstreamError = new AppError({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'unavailable',
      retryable: true,
    });

    await expect(
      service.execute(
        input('req_client'),
        async () => {
          throw clientError;
        },
        () => ({ value: 'unused' }),
      ),
    ).rejects.toBe(clientError);
    await expect(
      service.execute(
        input('req_retryable'),
        async () => {
          throw downstreamError;
        },
        () => ({ value: 'unused' }),
      ),
    ).rejects.toBe(downstreamError);

    await expect(
      service.execute(
        input('req_retryable_again'),
        async () => ({ value: 'retried' }),
        () => ({ value: 'unused' }),
      ),
    ).resolves.toEqual({ result: { value: 'retried' }, replay: false });

    expect(repository.deleted).toHaveLength(1);
    expect(repository.deleted[0]?.requestId).toBe('req_client');
    expect(repository.failed).toHaveLength(1);
    expect(repository.failed[0]?.requestId).toBe('req_retryable');
    expect(repository.completed[0]?.requestId).toBe('req_retryable_again');
  });

  it('returns timeout at the operation deadline while allowing sent work to complete in the background', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-03T00:00:00.000Z'));
    try {
      const repository = new FakeRepository();
      repository.nextReservations.push(
        { kind: 'claimed', requestId: 'req_timeout' },
        { kind: 'conflict', reason: 'pending' },
      );
      const service = new IdempotencyService(repository);
      let resolveWork: ((value: { value: string }) => void) | undefined;
      const workPromise = new Promise<{ value: string }>((resolve) => {
        resolveWork = resolve;
      });

      const timedOut = service
        .execute(
          {
            ...input('req_timeout', 10),
            backgroundLifecycle: { started: jest.fn(), settled: jest.fn() },
          },
          () => workPromise,
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(10);
      expect(await timedOut).toMatchObject({
        code: 'AI_SERVICE_TIMEOUT',
        httpStatus: 504,
      });
      await expect(
        service.execute(
          input('req_timeout_retry', 10),
          async () => ({ value: 'unused' }),
          () => ({ value: 'unused' }),
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

      resolveWork?.({ value: 'completed-after-timeout' });
      await jest.advanceTimersByTimeAsync(0);
      expect(repository.completed[0]?.responseBody).toEqual({
        value: 'completed-after-timeout',
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
