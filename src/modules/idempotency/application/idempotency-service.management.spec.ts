import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  FakeRepository,
  input,
  withFakeTimers,
} from '../../../../test/support/idempotency/idempotency-service.spec-support';
import { createIdempotencyFingerprint } from './idempotency-fingerprint';
import type {
  CompleteIdempotencyInput,
  IdempotencyReservation,
} from './idempotency-repository.port';
import { IdempotencyService } from './idempotency-service';

function managementInput() {
  const { environment: _env, ...base } = input();
  return base;
}

describe('IdempotencyService', () => {
  it('deletes the record when delayed downstream work eventually returns a 4xx', () =>
    withFakeTimers(async () => {
      const repository = new FakeRepository();
      repository.nextReservations.push({
        kind: 'claimed',
        requestId: 'req_background_client_error',
      });
      const service = new IdempotencyService(repository);
      let rejectWork: ((error: unknown) => void) | undefined;
      const workPromise = new Promise<{ value: string }>((_, reject) => {
        rejectWork = reject;
      });
      const downstreamClientError = new AppError({
        code: 'AI_SERVICE_ERROR',
        message: 'downstream rejected the request',
        retryable: false,
        downstreamStatus: 400,
      });

      const timedOut = service
        .execute(
          input('req_background_client_error', 50),
          () => workPromise,
          () => ({ value: 'unused' }),
        )
        .catch((error: unknown) => error);
      await jest.advanceTimersByTimeAsync(50);
      expect(await timedOut).toMatchObject({ code: 'AI_SERVICE_TIMEOUT' });

      rejectWork?.(downstreamClientError);
      await jest.advanceTimersByTimeAsync(0);
      expect(repository.deleted[0]?.requestId).toBe(
        'req_background_client_error',
      );
      expect(repository.failed).toHaveLength(0);
    }));

  it('ignores an idempotency key for operations catalogued as none', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);

    const result = await service.execute(
      {
        ...input(),
        operation: 'speaking.grading',
      },
      async () => ({ value: 'generated' }),
      () => ({ value: 'unused' }),
    );

    expect(result.replay).toBe(false);
    expect(repository.reserved).toHaveLength(0);
  });

  it('rejects a missing key for operations catalogued as required', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);
    const { idempotencyKey: _idempotencyKey, ...withoutKey } = input();

    await expect(
      service.execute(
        withoutKey,
        async () => ({ value: 'unused' }),
        () => ({ value: 'unused' }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', httpStatus: 400 });
  });

  it('allows optional management operations without a key', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);
    const { idempotencyKey: _idempotencyKey, ...withoutKey } =
      managementInput();

    const result = await service.execute(
      {
        ...withoutKey,
        operation: 'organizations.invitations.create',
        scope: 'management',
        responseStatus: 201,
      },
      async () => ({ invitationId: 'oiv_1' }),
      () => ({ invitationId: 'oiv_1' }),
    );

    expect(result).toEqual({
      result: { invitationId: 'oiv_1' },
      replay: false,
    });
    expect(repository.reserved).toHaveLength(0);
  });

  it('stores the management success status and actor scope', async () => {
    const repository = new FakeRepository();
    const service = new IdempotencyService(repository);

    await service.execute(
      {
        ...managementInput(),
        operation: 'organizations.invitations.create',
        scope: 'management',
        responseStatus: 201,
      },
      async () => ({ invitationId: 'oiv_1' }),
      () => ({ invitationId: 'oiv_1' }),
    );

    expect(repository.completed[0]).toMatchObject({
      actorScope: 'user_1',
      responseStatus: 201,
    });
    expect(repository.reserved[0]?.actorScope).toBe('user_1');
  });

  it('never replays a completed management result to a different actor (#303)', async () => {
    const repository = new InMemoryIdempotencyRepository();
    const service = new IdempotencyService(repository);
    const decode = (value: unknown) => value as { apiKeyId: string };
    const execution = (actorId: string, requestId: string) => ({
      ...managementInput(),
      operation: 'organizations.apiKeys.create' as const,
      scope: 'management' as const,
      actorId,
      idempotencyKey: 'mint-1',
      requestBody: { name: 'Backend' },
      requestId,
      responseStatus: 201,
    });

    const first = await service.execute(
      execution('user_1', 'req_first'),
      async () => ({ apiKeyId: 'ak_first' }),
      decode,
    );
    expect(first).toEqual({ result: { apiKeyId: 'ak_first' }, replay: false });

    // Same Organization, operation, client key, and body — but a different
    // acting account (including a new owner) runs its own work instead of
    // receiving the first actor's completed result.
    const secondWork = jest.fn(async () => ({ apiKeyId: 'ak_second' }));
    const second = await service.execute(
      execution('user_2', 'req_second'),
      secondWork,
      decode,
    );
    expect(second).toEqual({
      result: { apiKeyId: 'ak_second' },
      replay: false,
    });
    expect(secondWork).toHaveBeenCalledTimes(1);

    const firstActorRecord = await repository.findCompletedMatch({
      organizationId: 'org_acme',
      operation: 'organizations.apiKeys.create',
      actorScope: 'user_1',
      idempotencyKey: 'mint-1',
      fingerprintHex: createIdempotencyFingerprint({
        organizationId: 'org_acme',
        operation: 'organizations.apiKeys.create',
        environment: null,
        actorId: 'user_1',
        requestBody: { name: 'Backend' },
      }),
    });
    expect(firstActorRecord?.responseBody).toEqual({
      apiKeyId: 'ak_first',
    });
  });

  it('runs current management authorization before replaying a completed result', async () => {
    const repository = new FakeRepository();
    repository.nextReservations.push({
      kind: 'replay',
      responseStatus: 201,
      responseBody: { invitationId: 'oiv_1' },
    });
    const service = new IdempotencyService(repository);
    const order: string[] = [];
    const authorize = jest.fn(async () => {
      order.push('authorize');
    });
    const admit = jest.fn(async () => {
      order.push('admit');
    });
    const work = jest.fn(async () => ({ invitationId: 'unexpected' }));

    const result = await service.execute(
      {
        ...managementInput(),
        operation: 'organizations.invitations.create',
        scope: 'management',
        responseStatus: 201,
        beforeReplay: authorize,
        beforeDuplicate: admit,
      },
      work,
      (value) => {
        if (
          !isRecord(value) ||
          !('invitationId' in value) ||
          typeof value['invitationId'] !== 'string'
        ) {
          throw new Error('invalid replay');
        }
        return { invitationId: value['invitationId'] };
      },
    );

    expect(result).toEqual({
      result: { invitationId: 'oiv_1' },
      replay: true,
    });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['authorize', 'admit']);
    expect(work).not.toHaveBeenCalled();
  });

  it('keeps a management claim pending when completion storage fails', async () => {
    class CompletionFailureRepository extends FakeRepository {
      override complete(_input: CompleteIdempotencyInput): Promise<void> {
        return Promise.reject(new Error('database unavailable'));
      }
    }

    const repository = new CompletionFailureRepository();
    const service = new IdempotencyService(repository);

    await expect(
      service.execute(
        {
          ...managementInput(),
          operation: 'organizations.invitations.create',
          scope: 'management',
          responseStatus: 201,
        },
        async () => ({ invitationId: 'oiv_1' }),
        () => ({ invitationId: 'oiv_1' }),
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', httpStatus: 500 });

    expect(repository.failed).toHaveLength(0);
    expect(repository.completed).toHaveLength(0);
  });

  it('answers a retryable 503 when the idempotency store is down', async () => {
    class OutageRepository extends FakeRepository {
      override reserve(): Promise<IdempotencyReservation> {
        return Promise.reject(
          Object.assign(new Error('Connection terminated unexpectedly'), {
            name: 'PrismaClientInitializationError',
            code: 'P1001',
          }),
        );
      }
    }

    const service = new IdempotencyService(new OutageRepository());

    await expect(
      service.execute(
        input(),
        async () => ({ grading: 'ok' }),
        () => ({ grading: 'ok' }),
      ),
    ).rejects.toMatchObject({
      code: 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
    });
  });
});
