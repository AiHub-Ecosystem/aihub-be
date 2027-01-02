import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';

import { PostgresIdempotencyRepository } from './postgres-idempotency.repository';

class QueueClient {
  readonly queries: { text: string; values: readonly unknown[] }[] = [];

  constructor(private readonly responses: readonly (readonly unknown[])[]) {}

  async $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T> {
    // The Organization seam declares the tenant first; it is not a repository statement.
    if (query.includes('set_config')) return [] as T;
    this.queries.push({ text: query, values });
    return (this.responses[this.queries.length - 1] ?? []) as T;
  }

  /** Organization-scoped keys run in the seam's transaction (#785). */
  async transaction<T>(callback: (client: QueueClient) => Promise<T>) {
    return callback(this);
  }
}

function repositoryOver(client: QueueClient): PostgresIdempotencyRepository {
  return new PostgresIdempotencyRepository(prismaFromLegacyUnsafe(client));
}

const baseInput = {
  organizationId: 'org_acme',
  operation: 'writing.task1.grade' as const,
  actorScope: '',
  idempotencyKey: 'grade-1',
  fingerprintHex: 'a'.repeat(64),
  requestId: 'req_1',
  expiresAt: new Date('2026-09-08T00:00:00.000Z'),
};

const completeInput = {
  organizationId: baseInput.organizationId,
  operation: baseInput.operation,
  actorScope: baseInput.actorScope,
  idempotencyKey: baseInput.idempotencyKey,
  requestId: baseInput.requestId,
  responseStatus: 200,
  responseBody: { operation: baseInput.operation },
};

const attemptInput = {
  organizationId: baseInput.organizationId,
  operation: baseInput.operation,
  actorScope: baseInput.actorScope,
  idempotencyKey: baseInput.idempotencyKey,
  requestId: baseInput.requestId,
};

describe('PostgresIdempotencyRepository', () => {
  it('looks up only an unexpired completed row with the exact fingerprint', async () => {
    const client = new QueueClient([
      [
        {
          request_id: 'req_old',
          state: 'completed',
          response_status: 200,
          response_body: { stored: true },
        },
      ],
    ]);
    const repository = repositoryOver(client);

    await expect(
      repository.findCompletedMatch({
        organizationId: baseInput.organizationId,
        operation: baseInput.operation,
        actorScope: '',
        idempotencyKey: baseInput.idempotencyKey,
        fingerprintHex: baseInput.fingerprintHex,
      }),
    ).resolves.toEqual({
      responseStatus: 200,
      responseBody: { stored: true },
    });

    expect(client.queries).toHaveLength(1);
    expect(client.queries[0]?.values).toEqual([
      baseInput.organizationId,
      baseInput.organizationId,
      baseInput.operation,
      '',
      baseInput.idempotencyKey,
      baseInput.fingerprintHex,
    ]);
  });

  it('claims a new row from the insert and does not issue a second query', async () => {
    const client = new QueueClient([[{ request_id: 'req_1' }]]);
    const repository = repositoryOver(client);

    await expect(repository.reserve(baseInput)).resolves.toEqual({
      kind: 'claimed',
      requestId: 'req_1',
    });
    expect(client.queries).toHaveLength(1);
    expect(client.queries[0]?.values[2]).toBe('');
  });

  it('binds management reservations to the authenticated caller scope', async () => {
    const client = new QueueClient([[{ request_id: 'req_management' }]]);
    const repository = repositoryOver(client);

    await expect(
      repository.reserve({ ...baseInput, actorScope: 'usr_owner' }),
    ).resolves.toEqual({
      kind: 'claimed',
      requestId: 'req_management',
    });
    expect(client.queries[0]?.values[2]).toBe('usr_owner');
  });

  it('atomically reclaims failed rows and uses the fingerprint for completed replay', async () => {
    const failedClient = new QueueClient([[], [{ request_id: 'req_2' }]]);
    const failedRepository = repositoryOver(failedClient);
    await expect(
      failedRepository.reserve({ ...baseInput, requestId: 'req_2' }),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_2' });
    expect(failedClient.queries).toHaveLength(2);

    const replayClient = new QueueClient([
      [],
      [],
      [
        {
          request_fingerprint: baseInput.fingerprintHex,
          state: 'completed',
          request_id: 'req_old',
          response_status: 200,
          response_body: { operation: baseInput.operation },
        },
      ],
    ]);
    const replayRepository = repositoryOver(replayClient);
    await expect(replayRepository.reserve(baseInput)).resolves.toEqual({
      kind: 'replay',
      responseStatus: 200,
      responseBody: { operation: baseInput.operation },
    });
  });

  it('reclaims an expired pending row even when the new fingerprint differs and updates end_user_id', async () => {
    const client = new QueueClient([[], [{ request_id: 'req_expired' }]]);
    const repository = repositoryOver(client);
    const expiresAt = new Date('2026-09-08T00:00:00.000Z');

    await expect(
      repository.reserve({
        ...baseInput,
        fingerprintHex: 'b'.repeat(64),
        requestId: 'req_expired',
        endUserId: 'end-user-b',
        expiresAt,
      }),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_expired' });
    expect(client.queries).toHaveLength(2);
    expect(client.queries[1]?.text).toContain('end_user_id = $4');
    expect(client.queries[1]?.values).toEqual([
      'b'.repeat(64),
      'req_expired',
      expiresAt,
      'end-user-b',
      baseInput.organizationId,
      baseInput.organizationId,
      baseInput.operation,
      baseInput.actorScope,
      baseInput.idempotencyKey,
      'b'.repeat(64),
    ]);
  });

  it('binds null end_user_id when reclaiming a management-scope row', async () => {
    const client = new QueueClient([[], [{ request_id: 'req_mgmt_reclaim' }]]);
    const repository = repositoryOver(client);

    await expect(
      repository.reserve({
        ...baseInput,
        actorScope: 'usr_owner',
        requestId: 'req_mgmt_reclaim',
      }),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_mgmt_reclaim' });
    expect(client.queries[1]?.values[3]).toBeNull();
  });

  it('returns a fingerprint conflict without waiting on a pending row', async () => {
    const client = new QueueClient([
      [],
      [],
      [
        {
          request_fingerprint: 'b'.repeat(64),
          state: 'pending',
          request_id: 'req_old',
          response_status: null,
          response_body: null,
        },
      ],
    ]);
    const repository = repositoryOver(client);

    await expect(repository.reserve(baseInput)).resolves.toEqual({
      kind: 'conflict',
      reason: 'fingerprint',
    });
  });

  it('fails closed on a corrupt stored row instead of replaying or deleting it', async () => {
    const client = new QueueClient([
      [],
      [],
      [{ request_fingerprint: { invalid: true }, state: 'completed' }],
    ]);
    const repository = repositoryOver(client);

    await expect(repository.reserve(baseInput)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    });
  });

  it('fails when completion does not update the claimed row', async () => {
    const repository = repositoryOver(new QueueClient([[]]));

    await expect(repository.complete(completeInput)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    });
  });

  it('reads the row back when completion updates zero rows and accepts its own completed row (#498)', async () => {
    const client = new QueueClient([
      [],
      [
        {
          request_id: baseInput.requestId,
          state: 'completed',
          response_status: 200,
          response_body: { stored: true },
        },
      ],
    ]);
    const repository = repositoryOver(client);

    await expect(
      repository.complete({
        ...completeInput,
        inCompletionTransaction: async () => undefined,
      }),
    ).resolves.toEqual({ stored: true });
    expect(client.queries).toHaveLength(2);
  });

  it('returns the stored body on a lost-commit retry only for a completion with a side record', async () => {
    const storedRow = [
      {
        request_id: baseInput.requestId,
        state: 'completed',
        response_status: 200,
        response_body: { stored: true },
      },
    ];
    const withWrite = repositoryOver(new QueueClient([[], storedRow]));
    await expect(
      withWrite.complete({
        ...completeInput,
        inCompletionTransaction: async () => undefined,
      }),
    ).resolves.toEqual({ stored: true });

    // Without a side record nothing needs the stored body: the caller's own
    // result is returned unchanged instead of a JSON-round-tripped copy.
    const withoutWrite = repositoryOver(new QueueClient([[], storedRow]));
    await expect(withoutWrite.complete(completeInput)).resolves.toBeUndefined();
  });

  it('reads the row back when completion updates zero rows and rejects another request row (#498)', async () => {
    const client = new QueueClient([
      [],
      [
        {
          request_id: 'req_other',
          state: 'completed',
          response_status: 200,
          response_body: { stored: true },
        },
      ],
    ]);
    const repository = repositoryOver(client);

    await expect(repository.complete(completeInput)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    });
    expect(client.queries).toHaveLength(2);
  });

  it('accepts each state transition only when Postgres returns the claimed row', async () => {
    const client = new QueueClient([
      [{ request_id: baseInput.requestId }],
      [{ request_id: baseInput.requestId }],
      [{ request_id: baseInput.requestId }],
    ]);
    const repository = repositoryOver(client);

    await expect(repository.complete(completeInput)).resolves.toBeUndefined();
    await expect(repository.markFailed(attemptInput)).resolves.toBeUndefined();
    await expect(repository.delete(attemptInput)).resolves.toBeUndefined();
    expect(client.queries).toHaveLength(3);
  });

  it('fails when marking a claimed row does not update it', async () => {
    const repository = repositoryOver(new QueueClient([[]]));

    await expect(repository.markFailed(attemptInput)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    });
  });

  it('fails when deleting a claimed row does not delete it', async () => {
    const repository = repositoryOver(new QueueClient([[]]));

    await expect(repository.delete(attemptInput)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      httpStatus: 500,
    });
  });

  it('deletes expired records in one bounded cleanup batch', async () => {
    const client = new QueueClient([
      [{ request_id: 'req_expired' }],
      [{ request_id: 'req_expired_2' }],
    ]);
    const repository = repositoryOver(client);
    const cutoff = new Date('2026-10-01T00:00:00.000Z');

    await expect(repository.cleanupExpired(cutoff, 1)).resolves.toBe(1);
    await expect(repository.cleanupExpired(cutoff, 1)).resolves.toBe(1);
    expect(client.queries).toHaveLength(2);
    expect(client.queries[0]?.values).toEqual([cutoff, 1]);
    expect(client.queries[0]?.text).toContain('FOR UPDATE SKIP LOCKED');
  });
});
