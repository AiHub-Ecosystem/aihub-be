import { parseAiServiceRecoveryPhases } from './ai-service-recovery-ramp';

describe('parseAiServiceRecoveryPhases', () => {
  it.each([undefined, '', '   '])('leaves the gate off for %p', (value) => {
    expect(parseAiServiceRecoveryPhases(value)).toEqual({
      ok: true,
      phases: undefined,
    });
  });

  it('parses and freezes a valid phase map for both pools', () => {
    const result = parseAiServiceRecoveryPhases(
      JSON.stringify({
        'ai-writing': [
          { ratePerSecond: 0.5, burst: 2, minObservationMs: 30_000 },
          { ratePerSecond: 2, burst: 5, minObservationMs: 60_000 },
        ],
        'ai-speaking': [{ ratePerSecond: 1, burst: 1, minObservationMs: 1 }],
      }),
    );

    expect(result).toEqual({
      ok: true,
      phases: {
        'ai-writing': [
          { ratePerSecond: 0.5, burst: 2, minObservationMs: 30_000 },
          { ratePerSecond: 2, burst: 5, minObservationMs: 60_000 },
        ],
        'ai-speaking': [{ ratePerSecond: 1, burst: 1, minObservationMs: 1 }],
      },
    });
    if (!result.ok || result.phases === undefined) return;
    expect(Object.isFrozen(result.phases)).toBe(true);
    expect(Object.isFrozen(result.phases['ai-writing'])).toBe(true);
    expect(Object.isFrozen(result.phases['ai-writing']?.[0])).toBe(true);
  });

  it('accepts a map that configures only one protected pool', () => {
    const result = parseAiServiceRecoveryPhases(
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: 1, burst: 1, minObservationMs: 1_000 }],
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected the phases to parse');
    expect(result.phases?.['ai-speaking']).toBeUndefined();
    expect(result.phases?.['ai-writing']).toHaveLength(1);
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a JSON array', '[]'],
    ['a JSON string', '"ai-writing"'],
    ['an empty map', '{}'],
    ['an unknown pool', JSON.stringify({ 'ai-other': [] })],
    ['an empty phase list', JSON.stringify({ 'ai-writing': [] })],
    ['a non-array phase list', JSON.stringify({ 'ai-writing': {} })],
    ['a non-object phase', JSON.stringify({ 'ai-writing': [1] })],
    [
      'an unknown phase key',
      JSON.stringify({
        'ai-writing': [
          { ratePerSecond: 1, burst: 1, minObservationMs: 1, extra: 1 },
        ],
      }),
    ],
    [
      'a zero rate',
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: 0, burst: 1, minObservationMs: 1 }],
      }),
    ],
    [
      'a negative rate',
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: -1, burst: 1, minObservationMs: 1 }],
      }),
    ],
    [
      'a non-numeric rate',
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: '1', burst: 1, minObservationMs: 1 }],
      }),
    ],
    [
      'a fractional burst',
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: 1, burst: 1.5, minObservationMs: 1 }],
      }),
    ],
    [
      'a zero burst',
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: 1, burst: 0, minObservationMs: 1 }],
      }),
    ],
    [
      'a zero observation period',
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: 1, burst: 1, minObservationMs: 0 }],
      }),
    ],
    [
      'a missing observation period',
      JSON.stringify({
        'ai-writing': [{ ratePerSecond: 1, burst: 1 }],
      }),
    ],
    [
      'an observation period beyond the timer range',
      JSON.stringify({
        'ai-writing': [
          { ratePerSecond: 1, burst: 1, minObservationMs: 2_147_483_648 },
        ],
      }),
    ],
  ])('rejects %s', (_name, value) => {
    expect(parseAiServiceRecoveryPhases(value)).toEqual({ ok: false });
  });
});
