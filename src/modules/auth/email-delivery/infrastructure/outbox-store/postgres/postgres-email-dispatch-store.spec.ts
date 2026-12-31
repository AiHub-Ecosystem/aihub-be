import { prismaFromLegacyUnsafe } from '@/modules/persistence/testing/query-fake-client';
import { PostgresEmailDispatchStore } from './postgres-email-dispatch-store';

const ROW_ID = 'edr_01J00000000000000000000000';
const PREVIOUS_ATTEMPT_AT = new Date('2026-10-05T12:00:00.000Z');
const RETRY_AT = new Date('2026-10-05T12:01:00.000Z');
const fakeClient = (value: object) => prismaFromLegacyUnsafe(value) as never;

interface RefundIntent {
  readonly owner: string;
  readonly reservationGeneration: number;
  readonly previousAttempts: number;
  readonly previousAttemptAt: string | null;
  readonly retryAt: string;
  readonly reason: string;
}

interface RefundUpdate {
  readonly where: {
    readonly id: string;
    readonly status: 'queued';
    readonly leaseOwner: string;
    readonly attempts: number;
    readonly reservationGeneration: number;
    readonly refundIntent?: RefundIntent;
  };
  readonly data: {
    readonly refundIntent?: RefundIntent;
    readonly attempts?: number;
    readonly lastAttemptAt?: Date | null;
    readonly leaseOwner?: string | null;
    readonly leaseExpiresAt?: Date;
    readonly refundCommittedAt?: Date;
  };
}

describe('PostgresEmailDispatchStore', () => {
  it('reads the confirmed WAL checkpoint for its configured slot', async () => {
    const query = jest
      .fn()
      .mockResolvedValue([{ confirmed_flush_lsn: '0/42' }]);
    const store = new PostgresEmailDispatchStore(
      fakeClient({ $queryRawUnsafe: query }),
      undefined,
      'aihub_sandbox_email_delivery',
    );

    await expect(store.readWalConfirmedLsn()).resolves.toBe('0/42');
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('confirmed_flush_lsn'),
      'aihub_sandbox_email_delivery',
    );
  });

  it('stages the provider ID with first-handoff evidence', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const store = new PostgresEmailDispatchStore(
      fakeClient({
        emailDeliveryRequest: { updateMany },
      }),
    );

    await expect(
      store.recordFirstProviderHandoff({
        id: ROW_ID,
        owner: 'instance-a',
        handedOffAt: PREVIOUS_ATTEMPT_AT,
        providerMessageId: 'provider-id',
      }),
    ).resolves.toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: ROW_ID,
        status: 'queued',
        leaseOwner: 'instance-a',
        firstProviderHandoffAt: null,
      },
      data: {
        firstProviderHandoffAt: PREVIOUS_ATTEMPT_AT,
        providerMessageId: 'provider-id',
      },
    });
  });

  it('stages a retry provider ID after the first handoff timestamp, preserving it (#2405)', async () => {
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    const store = new PostgresEmailDispatchStore(
      fakeClient({
        emailDeliveryRequest: { updateMany },
      }),
    );

    await expect(
      store.recordFirstProviderHandoff({
        id: ROW_ID,
        owner: 'instance-a',
        handedOffAt: RETRY_AT,
        providerMessageId: 'provider-retry-id',
      }),
    ).resolves.toBe(false);
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(updateMany).toHaveBeenLastCalledWith({
      where: {
        id: ROW_ID,
        status: 'queued',
        leaseOwner: 'instance-a',
        providerMessageId: null,
      },
      data: { providerMessageId: 'provider-retry-id' },
    });
  });

  it('persists refund intent before committing the attempt refund', async () => {
    const calls: Array<[RefundUpdate]> = [];
    const updateMany = jest.fn(async (input: RefundUpdate) => {
      calls.push([input]);
      return { count: 1 };
    });
    const findUnique = jest.fn();
    const store = new PostgresEmailDispatchStore(
      fakeClient({
        emailDeliveryRequest: { updateMany, findUnique },
      }),
    );

    await store
      .releaseUnspentAttempt({
        id: ROW_ID,
        owner: 'instance-a',
        previousAttempts: 1,
        previousAttemptAt: PREVIOUS_ATTEMPT_AT,
        reservationGeneration: 2,
        reason: 'provider_transport',
        retryAt: RETRY_AT,
      })
      .then((outcome) => expect(outcome).toBe('committed'));

    const firstUpdate = calls[0]?.[0];
    if (firstUpdate === undefined)
      throw new Error('missing refund intent update');
    expect(firstUpdate.where.reservationGeneration).toBe(2);
    expect(firstUpdate.data.refundIntent).toEqual({
      owner: 'instance-a',
      reservationGeneration: 2,
      previousAttempts: 1,
      previousAttemptAt: PREVIOUS_ATTEMPT_AT.toISOString(),
      retryAt: RETRY_AT.toISOString(),
      reason: 'provider_transport',
    });
    const refundUpdate = calls[1]?.[0];
    if (refundUpdate === undefined)
      throw new Error('missing refund commit update');
    expect(refundUpdate.where.refundIntent).toEqual(
      firstUpdate.data.refundIntent,
    );
    expect(refundUpdate.data.attempts).toBe(1);
    expect(refundUpdate.data.refundCommittedAt).toBeInstanceOf(Date);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('reconciles a committed release after the first recovery read fails', async () => {
    const releasedRow = {
      status: 'queued',
      attempts: 1,
      lastAttemptAt: PREVIOUS_ATTEMPT_AT,
      leaseExpiresAt: RETRY_AT,
      leaseOwner: null,
      reservationGeneration: 0,
      refundIntent: {
        owner: 'instance-a',
        reservationGeneration: 0,
        previousAttempts: 1,
        previousAttemptAt: PREVIOUS_ATTEMPT_AT.toISOString(),
        retryAt: RETRY_AT.toISOString(),
        reason: 'unknown',
      },
      refundCommittedAt: RETRY_AT,
    };
    let updates = 0;
    const updateMany = jest.fn(async () => {
      updates += 1;
      if (updates === 1) throw new Error('connection lost after commit');
      return { count: 0 };
    });
    let reads = 0;
    const findUnique = jest.fn(async () => {
      reads += 1;
      if (reads === 1) throw new Error('database read failed');
      return releasedRow;
    });
    const store = new PostgresEmailDispatchStore(
      fakeClient({
        emailDeliveryRequest: { updateMany, findUnique },
      }),
    );
    const input = {
      id: ROW_ID,
      owner: 'instance-a',
      previousAttempts: 1,
      previousAttemptAt: PREVIOUS_ATTEMPT_AT,
      retryAt: RETRY_AT,
    };

    await expect(store.releaseUnspentAttempt(input)).rejects.toThrow(
      'database read failed',
    );
    await expect(store.releaseUnspentAttempt(input)).resolves.toBe('committed');

    expect(updateMany).toHaveBeenCalledTimes(3);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });

  describe('a refund for a row this worker no longer holds (#1033)', () => {
    const input = {
      id: ROW_ID,
      owner: 'instance-a',
      previousAttempts: 1,
      previousAttemptAt: PREVIOUS_ATTEMPT_AT,
      retryAt: RETRY_AT,
    };

    function storeOver(
      updateMany: jest.Mock,
      findUnique: jest.Mock,
    ): PostgresEmailDispatchStore {
      return new PostgresEmailDispatchStore(
        fakeClient({
          emailDeliveryRequest: { updateMany, findUnique },
        }),
      );
    }

    it.each([
      [
        'completed by another worker',
        {
          status: 'provider_accepted',
          attempts: 2,
          lastAttemptAt: RETRY_AT,
          leaseExpiresAt: null,
          leaseOwner: null,
        },
      ],
      [
        'held by another worker',
        {
          status: 'queued',
          attempts: 2,
          lastAttemptAt: RETRY_AT,
          leaseExpiresAt: RETRY_AT,
          leaseOwner: 'instance-b',
        },
      ],
      ['gone', null],
    ])(
      'settles without changing a row %s, so the pending refund can be dropped',
      async (_case, row) => {
        const updateMany = jest.fn().mockResolvedValue({ count: 0 });
        const findUnique = jest.fn().mockResolvedValue(row);

        await expect(
          storeOver(updateMany, findUnique).releaseUnspentAttempt(input),
        ).resolves.toBe('refused');
        expect(updateMany).toHaveBeenCalledTimes(2);
      },
    );

    it('still fails when the refund could not be written to a row this worker holds', async () => {
      const updateMany = jest
        .fn()
        .mockRejectedValue(new Error('connection lost before commit'));
      const findUnique = jest.fn().mockResolvedValue({
        status: 'queued',
        attempts: 2,
        lastAttemptAt: RETRY_AT,
        leaseExpiresAt: RETRY_AT,
        leaseOwner: 'instance-a',
        reservationGeneration: 0,
        refundIntent: null,
        refundCommittedAt: null,
      });

      await expect(
        storeOver(updateMany, findUnique).releaseUnspentAttempt(input),
      ).rejects.toThrow('connection lost before commit');
    });

    it('still fails when the row cannot be read to tell', async () => {
      const updateMany = jest.fn().mockResolvedValue({ count: 0 });
      const findUnique = jest
        .fn()
        .mockRejectedValue(new Error('database read failed'));

      await expect(
        storeOver(updateMany, findUnique).releaseUnspentAttempt(input),
      ).rejects.toThrow('database read failed');
    });
  });
});
