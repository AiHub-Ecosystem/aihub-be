import {
  type IdempotencyOperation,
  ORGANIZATION_CREATE_OPERATION,
} from '@/modules/idempotency/application/idempotency-operation';
import type { IdempotencyRepositoryPort } from '@/modules/idempotency/application/idempotency-repository.port';

export interface IdempotencyOwnerKey {
  readonly organizationId: string | null;
  readonly operation: IdempotencyOperation;
  readonly actorScope: string;
  readonly idempotencyKey: string;
}

export function idempotencyRepositoryContract(
  createRepo: () => IdempotencyRepositoryPort,
  reset: () => Promise<void>,
  readEndUserId: (
    key: IdempotencyOwnerKey,
  ) => Promise<string | null | undefined>,
): void {
  let repo: IdempotencyRepositoryPort;

  beforeEach(async () => {
    await reset();
    repo = createRepo();
  });

  const baseInput = (
    overrides: Partial<{
      organizationId: string | null;
      operation: IdempotencyOperation;
      actorScope: string;
      endUserId: string;
      idempotencyKey: string;
      fingerprintHex: string;
      requestId: string;
      expiresAt: Date;
    }> = {},
  ) => ({
    organizationId: 'org_1',
    operation: ORGANIZATION_CREATE_OPERATION,
    actorScope: '',
    idempotencyKey: 'key-1',
    fingerprintHex: 'a'.repeat(64),
    requestId: 'req_1',
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  });

  it('claims a new key', async () => {
    const r = await repo.reserve(baseInput());
    expect(r).toEqual({ kind: 'claimed', requestId: 'req_1' });
  });

  it('conflicts with pending on same key', async () => {
    await repo.reserve(baseInput());
    const r = await repo.reserve(baseInput({ requestId: 'req_2' }));
    expect(r).toEqual({ kind: 'conflict', reason: 'pending' });
  });

  it('conflicts on fingerprint mismatch', async () => {
    await repo.reserve(baseInput());
    const r = await repo.reserve(baseInput({ fingerprintHex: 'b'.repeat(64) }));
    expect(r).toEqual({ kind: 'conflict', reason: 'fingerprint' });
  });

  it('replays completed with stored status and body', async () => {
    await repo.reserve(baseInput());
    await repo.complete({
      organizationId: 'org_1',
      operation: ORGANIZATION_CREATE_OPERATION,
      actorScope: '',
      idempotencyKey: 'key-1',
      requestId: 'req_1',
      responseStatus: 201,
      responseBody: { ok: true },
    });
    const r = await repo.reserve(baseInput({ requestId: 'req_2' }));
    expect(r).toEqual({
      kind: 'replay',
      responseStatus: 201,
      responseBody: { ok: true },
    });
  });

  it('reclaims a failed record', async () => {
    await repo.reserve(baseInput());
    await repo.markFailed({
      organizationId: 'org_1',
      operation: ORGANIZATION_CREATE_OPERATION,
      actorScope: '',
      idempotencyKey: 'key-1',
      requestId: 'req_1',
    });
    const r = await repo.reserve(baseInput({ requestId: 'req_2' }));
    expect(r).toEqual({ kind: 'claimed', requestId: 'req_2' });
  });

  it('reclaims an expired record', async () => {
    await repo.reserve(baseInput({ expiresAt: new Date(Date.now() - 1000) }));
    const r = await repo.reserve(baseInput({ requestId: 'req_2' }));
    expect(r).toEqual({ kind: 'claimed', requestId: 'req_2' });
  });

  it('stores a completion write replacement and returns it on retry', async () => {
    await repo.reserve(baseInput());
    const completed = await repo.complete({
      organizationId: 'org_1',
      operation: ORGANIZATION_CREATE_OPERATION,
      actorScope: '',
      idempotencyKey: 'key-1',
      requestId: 'req_1',
      responseStatus: 201,
      responseBody: { original: true },
      inCompletionTransaction: () => Promise.resolve({ replaced: true }),
    });
    expect(completed).toEqual({ replaced: true });
    const replay = await repo.reserve(baseInput({ requestId: 'req_2' }));
    expect(replay).toEqual({
      kind: 'replay',
      responseStatus: 201,
      responseBody: { replaced: true },
    });
  });

  it('keeps the stored body when a lost-commit retry completes again', async () => {
    await repo.reserve(baseInput());
    const completion = {
      organizationId: 'org_1',
      operation: ORGANIZATION_CREATE_OPERATION,
      actorScope: '',
      idempotencyKey: 'key-1',
      requestId: 'req_1',
      responseStatus: 201,
      responseBody: { original: true },
      inCompletionTransaction: () => Promise.resolve({ replaced: true }),
    };
    await repo.complete(completion);
    await expect(repo.complete(completion)).resolves.toEqual({
      replaced: true,
    });
  });

  it('keeps the stored body when a caller returns undefined', async () => {
    await repo.reserve(baseInput());
    const completed = await repo.complete({
      organizationId: 'org_1',
      operation: ORGANIZATION_CREATE_OPERATION,
      actorScope: '',
      idempotencyKey: 'key-1',
      requestId: 'req_1',
      responseStatus: 201,
      responseBody: { original: true },
      inCompletionTransaction: () => Promise.resolve(undefined),
    });
    expect(completed).toBeUndefined();
    const replay = await repo.reserve(baseInput({ requestId: 'req_2' }));
    expect(replay).toEqual({
      kind: 'replay',
      responseStatus: 201,
      responseBody: { original: true },
    });
  });

  it('cleanupExpired removes expired records', async () => {
    await repo.reserve(baseInput({ expiresAt: new Date(Date.now() - 1000) }));
    const count = await repo.cleanupExpired(undefined, 1);
    expect(count).toBe(1);
  });

  it('rebinds end_user_id when reclaiming an expired gateway record for another End-User', async () => {
    const ownerKey: IdempotencyOwnerKey = {
      organizationId: 'org_1',
      operation: 'writing.task1.grade',
      actorScope: '',
      idempotencyKey: 'gateway-expired-owner',
    };
    await repo.reserve(
      baseInput({
        ...ownerKey,
        endUserId: 'end-user-a',
        requestId: 'req_a',
        expiresAt: new Date(Date.now() - 1000),
      }),
    );
    await expect(readEndUserId(ownerKey)).resolves.toBe('end-user-a');

    await expect(
      repo.reserve(
        baseInput({
          ...ownerKey,
          endUserId: 'end-user-b',
          fingerprintHex: 'b'.repeat(64),
          requestId: 'req_b',
        }),
      ),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_b' });
    await expect(readEndUserId(ownerKey)).resolves.toBe('end-user-b');
  });

  it('keeps end_user_id null on management claims and keeps the subject on failed gateway reclaims', async () => {
    const managementKey: IdempotencyOwnerKey = {
      organizationId: 'org_1',
      operation: ORGANIZATION_CREATE_OPERATION,
      actorScope: 'usr_owner',
      idempotencyKey: 'management-expired-owner',
    };
    await repo.reserve(
      baseInput({
        ...managementKey,
        requestId: 'req_mgmt_1',
        expiresAt: new Date(Date.now() - 1000),
      }),
    );
    await repo.reserve(
      baseInput({
        ...managementKey,
        requestId: 'req_mgmt_2',
      }),
    );
    await expect(readEndUserId(managementKey)).resolves.toBeNull();

    const gatewayKey: IdempotencyOwnerKey = {
      organizationId: 'org_1',
      operation: 'writing.task1.grade',
      actorScope: '',
      idempotencyKey: 'gateway-failed-owner',
    };
    await repo.reserve(
      baseInput({
        ...gatewayKey,
        endUserId: 'end-user-a',
        requestId: 'req_fail_1',
      }),
    );
    await repo.markFailed({ ...gatewayKey, requestId: 'req_fail_1' });
    await expect(
      repo.reserve(
        baseInput({
          ...gatewayKey,
          endUserId: 'end-user-a',
          requestId: 'req_fail_2',
        }),
      ),
    ).resolves.toEqual({ kind: 'claimed', requestId: 'req_fail_2' });
    await expect(readEndUserId(gatewayKey)).resolves.toBe('end-user-a');
  });
}
