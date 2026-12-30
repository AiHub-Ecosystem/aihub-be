import type { EmailDispatchPollerPort } from '@/modules/auth/email-delivery/application/ports/email-dispatch-store.port';
import {
  ADDRESS,
  NOW,
  OWNER_A,
  OWNER_B,
  leaseDatabase,
  seedLeaseRequest,
} from '../email-dispatch-lease.fixture';

type ClaimOwnedMethod<Port extends object> = {
  [Key in keyof Port]: Port[Key] extends (input: infer Input) => unknown
    ? Input extends { owner: string } | { claim: Date }
      ? Key
      : never
    : never;
}[keyof Port];
type Mutation = Exclude<ClaimOwnedMethod<EmailDispatchPollerPort>, 'claim'>;
type Identity = { id: string; owner: string; claim: Date };
type ContractCase = {
  report?: true;
  stale: 'throws' | 'false' | 'refused';
  run: (identity: Identity) => Promise<unknown>;
  expected: object;
};

const { pool, client, store, reset, close } = leaseDatabase();
const AT = new Date(NOW.getTime() + 1_001);
const EXPIRY = new Date(NOW.getTime() + 61_001);
const requestInput = ({ id, owner }: Identity) => ({
  id,
  owner,
  attemptedAt: AT,
});

// Keys come from the port's input identities: a new claim-owned mutation is a type error until covered.
const cases = {
  reserveAttempt: {
    stale: 'throws',
    run: (identity) =>
      store.reserveAttempt({
        ...requestInput(identity),
        recipient: ADDRESS,
        leaseExpiresAt: EXPIRY,
      }),
    expected: {
      attempts: 2,
      lastAttemptAt: AT,
      leaseOwner: OWNER_B,
      leaseExpiresAt: EXPIRY,
    },
  },
  recordFirstProviderHandoff: {
    stale: 'false',
    run: ({ id, owner }) =>
      store.recordFirstProviderHandoff({
        id,
        owner,
        handedOffAt: AT,
        providerMessageId: 'provider-contract',
      }),
    expected: {
      firstProviderHandoffAt: AT,
      providerMessageId: 'provider-contract',
      leaseOwner: OWNER_B,
    },
  },
  markProviderAccepted: {
    stale: 'throws',
    run: (identity) =>
      store.markProviderAccepted({
        ...requestInput(identity),
        providerMessageId: 'provider-contract',
      }),
    expected: {
      status: 'provider_accepted',
      payloadCiphertext: null,
      leaseOwner: null,
      providerMessageId: 'provider-contract',
    },
  },
  markFailed: {
    stale: 'throws',
    run: ({ id, owner }) =>
      store.markFailed({ id, owner, failedAt: AT, errorCode: 'timeout' }),
    expected: {
      status: 'failed',
      lastErrorCode: 'timeout',
      payloadCiphertext: null,
      leaseOwner: null,
    },
  },
  markCancelled: {
    stale: 'throws',
    run: ({ id, owner }) =>
      store.markCancelled({
        id,
        owner,
        cancelledAt: AT,
        reason: 'not_actionable',
      }),
    expected: {
      status: 'cancelled',
      cancelReason: 'not_actionable',
      payloadCiphertext: null,
      leaseOwner: null,
    },
  },
  recordFailedAttempt: {
    stale: 'throws',
    run: (identity) =>
      store.recordFailedAttempt({
        ...requestInput(identity),
        errorCode: 'timeout',
      }),
    expected: {
      status: 'queued',
      attempts: 1,
      lastAttemptAt: AT,
      lastErrorCode: 'timeout',
      leaseOwner: null,
      leaseExpiresAt: null,
    },
  },
  releaseDeferred: {
    stale: 'throws',
    run: ({ id, owner }) =>
      store.releaseDeferred({ id, owner, retryAt: EXPIRY }),
    expected: {
      status: 'queued',
      attempts: 1,
      leaseOwner: null,
      leaseExpiresAt: EXPIRY,
    },
  },
  releaseUnspentAttempt: {
    stale: 'refused',
    run: ({ id, owner }) =>
      store.releaseUnspentAttempt({
        id,
        owner,
        previousAttempts: 0,
        previousAttemptAt: null,
        retryAt: EXPIRY,
      }),
    expected: {
      status: 'queued',
      attempts: 0,
      lastAttemptAt: null,
      leaseOwner: null,
      leaseExpiresAt: EXPIRY,
    },
  },
  markFailureReported: {
    report: true,
    stale: 'throws',
    run: ({ id, claim }) =>
      store.markFailureReported({ id, claim, reportedAt: AT }),
    expected: { failureReportedAt: AT, failureNotifyLeaseExpiresAt: null },
  },
  releaseFailureNotification: {
    report: true,
    stale: 'throws',
    run: ({ id, claim }) => store.releaseFailureNotification({ id, claim }),
    expected: { failureReportedAt: null, failureNotifyLeaseExpiresAt: null },
  },
} satisfies Record<Mutation, ContractCase>;

// A missing case cannot satisfy the authoritative port coverage, even for a newly added method.
type FutureMutation = Mutation | 'futureClaimOwnedMutation';
// @ts-expect-error The added claim-owned method requires its own contract case.
const incomplete: Record<FutureMutation, ContractCase> = cases;
void incomplete;

beforeEach(reset);
afterAll(close);

async function claimReports(id: string): Promise<readonly [Date, Date]> {
  await client.orm.public.EmailDeliveryRequest.where({ id }).updateFirst({
    status: 'failed',
    payloadCiphertext: null,
    completedAt: NOW,
    lastErrorCode: 'timeout',
  });
  const [first] = await store.claimUnreportedFailures({
    limit: 1,
    now: NOW,
    leaseMs: 1_000,
  });
  expect(first?.id).toBe(id);
  const [second] = await store.claimUnreportedFailures({
    limit: 1,
    now: AT,
    leaseMs: 60_000,
  });
  expect(second?.id).toBe(id);
  if (!first || !second) throw new Error('Both report claims must exist');
  return [first.claim, second.claim];
}

async function claimDispatch(id: string): Promise<readonly [Date, Date]> {
  expect(
    await store.claim({ owner: OWNER_A, limit: 1, now: NOW, leaseMs: 1_000 }),
  ).toHaveLength(1);
  expect(
    await store.claim({ owner: OWNER_B, limit: 1, now: AT, leaseMs: 60_000 }),
  ).toHaveLength(1);
  await client.orm.public.EmailDeliveryRequest.where({ id }).updateFirst({
    attempts: 1,
    lastAttemptAt: new Date(NOW.getTime() - 600_000),
    lastErrorCode: 'provider_rejected',
  });
  return [NOW, AT];
}

describe('every email outbox claim-owned mutation (#1348)', () => {
  it.each(Object.entries(cases))(
    '%s isolates stale claims and permits the replacement claimant',
    async (_method, contract: ContractCase) => {
      const id = await seedLeaseRequest(pool);
      const [firstClaim, secondClaim] = await (contract.report
        ? claimReports(id)
        : claimDispatch(id));
      const before = await client.orm.public.EmailDeliveryRequest.where((f) =>
        f.id.eq(id),
      ).firstOrThrow();
      const stale = await contract
        .run({ id, owner: OWNER_A, claim: firstClaim })
        .then(
          (value) => ({ value }),
          (error: unknown) => ({
            error: error instanceof Error ? error.message : error,
          }),
        );
      expect(stale).toEqual(
        {
          throws: {
            error: 'Email delivery request is not in a queued state',
          },
          false: { value: false },
          refused: { value: 'refused' },
        }[contract.stale],
      );
      expect(
        await client.orm.public.EmailDeliveryRequest.where((f) =>
          f.id.eq(id),
        ).firstOrThrow(),
      ).toEqual(before);

      await contract.run({ id, owner: OWNER_B, claim: secondClaim });
      expect(
        await client.orm.public.EmailDeliveryRequest.where((f) =>
          f.id.eq(id),
        ).firstOrThrow(),
      ).toMatchObject(contract.expected);
    },
  );

  it('stages a later provider ID without replacing the first timestamp or a staged ID (#2405)', async () => {
    const id = await seedLeaseRequest(pool);
    await store.claim({ owner: OWNER_A, limit: 1, now: NOW, leaseMs: 60_000 });
    const firstAt = new Date(NOW.getTime() + 1_000);
    expect(
      await store.recordFirstProviderHandoff({
        id,
        owner: OWNER_A,
        handedOffAt: firstAt,
        providerMessageId: undefined,
      }),
    ).toBe(true);
    expect(
      await store.recordFirstProviderHandoff({
        id,
        owner: OWNER_A,
        handedOffAt: new Date(NOW.getTime() + 2_000),
        providerMessageId: 'retry-provider-id',
      }),
    ).toBe(false);
    expect(
      await client.orm.public.EmailDeliveryRequest.where((f) =>
        f.id.eq(id),
      ).firstOrThrow(),
    ).toMatchObject({
      firstProviderHandoffAt: firstAt,
      providerMessageId: 'retry-provider-id',
    });

    expect(
      await store.recordFirstProviderHandoff({
        id,
        owner: OWNER_A,
        handedOffAt: new Date(NOW.getTime() + 3_000),
        providerMessageId: 'other-provider-id',
      }),
    ).toBe(false);
    expect(
      await client.orm.public.EmailDeliveryRequest.where((f) =>
        f.id.eq(id),
      ).firstOrThrow(),
    ).toMatchObject({ providerMessageId: 'retry-provider-id' });
  });
});
