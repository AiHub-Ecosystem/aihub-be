import { storedMeteringEvidenceFixture as evidence } from '../../../../../../test/support/metering/stored-metering-evidence.fixture';
import {
  finalizeInputFromStoredMeteringEvidence,
  parseStoredMeteringEvidence,
  storedMeteringEvidence,
} from './stored-metering-evidence';

const occurredAt = new Date('2026-12-14T10:00:00.000Z');

describe('storedMeteringEvidence', () => {
  it('snapshots attribution, telemetry and billing basis into JSON-ready evidence', () => {
    const stored = storedMeteringEvidence({
      attribution: {
        organizationId: 'org_acme',
        apiKeyId: 'ak_backend',
        actorId: 'student_123',
        operation: 'writing.v2.task1.grade',
        environment: 'production',
      },
      requestId: 'req_510:background',
      billingBasis: 'background_completion',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      models: [{ provider: 'provider-y', name: 'model-x' }],
      downstreamMs: 80,
      aiProcessingMs: 70,
      totalMs: 100,
      occurredAt,
      billableRequests: 1,
    });

    expect(stored).toEqual(
      evidence({
        requestId: 'req_510:background',
        billingBasis: 'background_completion',
      }),
    );
    expect(
      parseStoredMeteringEvidence(JSON.parse(JSON.stringify(stored))),
    ).toEqual(stored);
  });

  it('drops unusable telemetry instead of storing it', () => {
    const stored = storedMeteringEvidence({
      attribution: {
        organizationId: 'org_acme',
        apiKeyId: 'ak_backend',
        operation: 'speaking.v2.question-grading',
        environment: 'production',
      },
      requestId: 'sgj_01J8QK3M7XW2P5NRTVA9BCDEFG',
      billingBasis: 'response',
      usage: { inputTokens: -1 },
      downstreamMs: Number.NaN,
      totalMs: -5,
      occurredAt,
      billableRequests: 0,
    });

    expect(stored.usage).toBeUndefined();
    expect(stored.downstreamMs).toBeUndefined();
    expect(stored.totalMs).toBe(0);
    expect(stored.billableRequests).toBe(0);
  });
});

describe('parseStoredMeteringEvidence', () => {
  it('refuses malformed evidence instead of guessing', () => {
    expect(parseStoredMeteringEvidence(null)).toBeUndefined();
    expect(parseStoredMeteringEvidence('evidence')).toBeUndefined();
    expect(
      parseStoredMeteringEvidence({ ...evidence(), requestId: '' }),
    ).toBeUndefined();
    expect(
      parseStoredMeteringEvidence({ ...evidence(), operation: 'nope' }),
    ).toBeUndefined();
    expect(
      parseStoredMeteringEvidence({ ...evidence(), billableRequests: 2 }),
    ).toBeUndefined();
    expect(
      parseStoredMeteringEvidence({ ...evidence(), occurredAt: 'not-a-date' }),
    ).toBeUndefined();
    expect(
      parseStoredMeteringEvidence({ ...evidence(), billingBasis: 'other' }),
    ).toBeUndefined();
  });

  it('keeps only well-formed usage and models', () => {
    const parsed = parseStoredMeteringEvidence({
      ...evidence(),
      usage: { inputTokens: 3, outputTokens: 'many' },
      models: [{ provider: 'p', name: 'm' }, { provider: 1 }],
    });

    expect(parsed?.usage).toEqual({ inputTokens: 3 });
    expect(parsed?.models).toEqual([{ provider: 'p', name: 'm' }]);
  });
});

describe('finalizeInputFromStoredMeteringEvidence', () => {
  it('rebuilds the finalizer input with the original event time', () => {
    const input = finalizeInputFromStoredMeteringEvidence(
      evidence({ quotaUnverified: true }),
    );

    expect(input).toMatchObject({
      requestId: 'req_510',
      organizationId: 'org_acme',
      operation: 'writing.v2.task1.grade',
      outcome: 'success',
      httpStatus: 200,
      billingBasis: 'response',
      modelCalled: true,
      quotaUnverified: true,
      occurredAt,
    });
    expect(input.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
  });
});
