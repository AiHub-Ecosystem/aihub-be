import type {
  UnmeteredResultCandidate,
  UnmeteredResultRecoveryRepositoryPort,
} from '@/modules/metering/usage-recording/application/ports/unmetered-result-recovery-repository.port';
import type { UsageRecord } from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import type { EndUserErasureFencePort } from '@/modules/privacy/public/end-user-erasure-fence';
import { storedMeteringEvidenceFixture as evidence } from '../../../../../../test/support/metering/stored-metering-evidence.fixture';
import { UnmeteredResultRecoveryService } from './unmetered-result-recovery';

const NOW = new Date('2026-12-14T12:00:00.000Z');
// writing.v2.task1.grade timeout is 60s: guard = 2*60s + 60s = 3 minutes.
const COMMITTED_LONG_AGO = new Date('2026-12-14T11:00:00.000Z');
const COMMITTED_JUST_NOW = new Date('2026-12-14T11:59:30.000Z');

function harness(
  options: {
    candidates?: readonly UnmeteredResultCandidate[];
    closed?: boolean;
    failRequestId?: string;
    lockHeld?: boolean;
    fence?: EndUserErasureFencePort;
  } = {},
) {
  const inserted: UsageRecord[] = [];
  const repository: UnmeteredResultRecoveryRepositoryPort = {
    findCandidates: async () => options.candidates ?? [],
    isBillingMonthClosed: async () => options.closed ?? false,
    countUnmeteredByReason: async () => ({
      closedMonth: 0,
      writeFailedAfter1h: 0,
      expiringWithoutUsage: 0,
    }),
    withRecoveryLock: async (run) =>
      options.lockHeld === true ? undefined : run(),
  };
  const service = new UnmeteredResultRecoveryService(
    repository,
    {
      insert: async (record) => {
        if (
          options.failRequestId !== undefined &&
          record.requestId === options.failRequestId
        ) {
          throw new Error('database unavailable');
        }
        inserted.push(record);
      },
    },
    options.fence ?? { isFenced: async () => false },
  );
  return { service, inserted };
}

describe('UnmeteredResultRecoveryService', () => {
  it('rebuilds the original billable row from stored evidence', async () => {
    const { service, inserted } = harness({
      candidates: [{ evidence: evidence(), committedAt: COMMITTED_LONG_AGO }],
    });

    await expect(service.recover(NOW)).resolves.toBe(1);

    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      requestId: 'req_510',
      organizationId: 'org_acme',
      billableRequests: 1,
      billingBasis: 'response',
      meteringStatus: 'complete',
      recoveredAt: NOW,
      occurredAt: new Date('2026-12-14T10:00:00.000Z'),
    });
    expect(inserted[0]?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });

  it('writes a late failed-job completion as non-billable telemetry', async () => {
    const { service, inserted } = harness({
      candidates: [
        {
          evidence: evidence({
            operation: 'speaking.v2.question-grading',
            requestId: 'sgj_01J8QK3M7XW2P5NRTVA9BCDEFG',
            billableRequests: 0,
          }),
          committedAt: COMMITTED_LONG_AGO,
        },
      ],
    });

    await service.recover(NOW);

    expect(inserted[0]?.billableRequests).toBe(0);
    expect(inserted[0]?.requestId).toBe('sgj_01J8QK3M7XW2P5NRTVA9BCDEFG');
  });

  it('leaves results inside the operation guard window alone', async () => {
    const { service, inserted } = harness({
      candidates: [{ evidence: evidence(), committedAt: COMMITTED_JUST_NOW }],
    });

    await expect(service.recover(NOW)).resolves.toBe(0);
    expect(inserted).toHaveLength(0);
  });

  it('never writes into a closed billing month', async () => {
    const { service, inserted } = harness({
      closed: true,
      candidates: [{ evidence: evidence(), committedAt: COMMITTED_LONG_AGO }],
    });

    await expect(service.recover(NOW)).resolves.toBe(0);
    expect(inserted).toHaveLength(0);
  });

  it('skips malformed evidence instead of guessing a row', async () => {
    const { service, inserted } = harness({
      candidates: [
        {
          evidence: { requestId: 'req_partial' },
          committedAt: COMMITTED_LONG_AGO,
        },
        { evidence: evidence(), committedAt: COMMITTED_LONG_AGO },
      ],
    });

    await expect(service.recover(NOW)).resolves.toBe(1);
    expect(inserted).toHaveLength(1);
  });

  it('does nothing when another slot holds the recovery lock', async () => {
    const { service, inserted } = harness({
      lockHeld: true,
      candidates: [{ evidence: evidence(), committedAt: COMMITTED_LONG_AGO }],
    });

    await expect(service.recover(NOW)).resolves.toBe(0);
    expect(inserted).toHaveLength(0);
  });

  it('continues past a failing write so later candidates still recover', async () => {
    const { service, inserted } = harness({
      candidates: [
        { evidence: evidence(), committedAt: COMMITTED_LONG_AGO },
        {
          evidence: evidence({ requestId: 'req_after_failure' }),
          committedAt: COMMITTED_LONG_AGO,
        },
      ],
      failRequestId: 'req_510',
    });

    await expect(service.recover(NOW)).resolves.toBe(1);
    expect(inserted.map((record) => record.requestId)).toEqual([
      'req_after_failure',
    ]);
  });

  it('recovers a fenced subject without its actor and keeps every other actor', async () => {
    const { service, inserted } = harness({
      fence: {
        isFenced: async (subject) =>
          subject.organizationId === 'org_acme' &&
          subject.endUserId === 'student_123',
      },
      candidates: [
        evidence({ requestId: 'req_erased' }),
        evidence({ requestId: 'req_other_user', actorId: 'student_456' }),
        evidence({ requestId: 'req_other_org', organizationId: 'org_other' }),
      ].map((stored) => ({
        evidence: stored,
        committedAt: COMMITTED_LONG_AGO,
      })),
    });

    await expect(service.recover(NOW)).resolves.toBe(3);

    expect(inserted[0]).toMatchObject({
      requestId: 'req_erased',
      billableRequests: 1,
    });
    expect(inserted.map((record) => record.actorId)).toEqual([
      undefined,
      'student_456',
      'student_123',
    ]);
  });

  it('leaves a result for the next tick when the erasure fence cannot be read', async () => {
    const { service, inserted } = harness({
      fence: {
        isFenced: async (subject) => {
          if (subject.endUserId === 'student_123') {
            throw new Error('control plane unavailable');
          }
          return false;
        },
      },
      candidates: [
        evidence(),
        evidence({ requestId: 'req_other_user', actorId: 'student_456' }),
      ].map((stored) => ({
        evidence: stored,
        committedAt: COMMITTED_LONG_AGO,
      })),
    });

    await expect(service.recover(NOW)).resolves.toBe(1);

    expect(inserted.map((record) => record.requestId)).toEqual([
      'req_other_user',
    ]);
  });
});
