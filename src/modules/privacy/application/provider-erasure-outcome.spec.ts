import { providerErasureOutcome } from './provider-erasure-outcome';

const BEFORE = new Date('2027-01-02T10:00:00.000Z');
const AFTER = new Date('2027-01-02T10:00:02.000Z');

describe('providerErasureOutcome', () => {
  it('records database-clock evidence when completed', () => {
    expect(
      providerErasureOutcome(
        { kind: 'completed', status: 204 },
        BEFORE,
        AFTER,
        'speaking_provider_unavailable',
      ),
    ).toEqual({
      kind: 'completed',
      evidence: {
        requested_at: '2027-01-02T10:00:00.000Z',
        confirmed_at: '2027-01-02T10:00:02.000Z',
        status: 204,
      },
    });
  });

  it.each([
    'writing_provider_unavailable',
    'speaking_provider_unavailable',
  ] as const)('maps retry with %s and notBefore from after', (errorCode) => {
    expect(
      providerErasureOutcome(
        { kind: 'retry', status: 503, retryAfterMs: 5_000 },
        BEFORE,
        AFTER,
        errorCode,
      ),
    ).toEqual({
      kind: 'unresolved',
      errorCode,
      notBefore: new Date('2027-01-02T10:00:07.000Z'),
    });
  });

  it.each([
    'provider_disabled',
    'unauthorized',
    'not_configured',
    'unexpected_status',
  ] as const)('maps action_required code %s', (errorCode) => {
    expect(
      providerErasureOutcome(
        { kind: 'action_required', errorCode },
        BEFORE,
        AFTER,
        'speaking_provider_unavailable',
      ),
    ).toEqual({ kind: 'action_required', errorCode });
  });
});
