import { stableOffsetMs } from '@/common/ids/stable-offset';

import {
  type GcraParameters,
  RATE_WINDOW_US,
  evaluateGcra,
  gcraParameters,
  gcraRateLimitDecision,
} from './gcra-rate-limit';
import {
  RATE_WINDOW_MS,
  rateLimitDecision,
  rateLimitWindow,
} from './rate-limit-window';

const NOW_MS = 1_782_000_000_000;
const T0_US = NOW_MS * 1_000;

interface Offer {
  readonly atUs: number;
  readonly costUnits?: number;
}

interface Admission {
  readonly atUs: number;
  readonly costUnits: number;
}

function simulate(
  parameters: GcraParameters,
  offers: readonly Offer[],
): { admitted: Admission[]; refused: number; finalTat: number } {
  let tat: number | undefined;
  const admitted: Admission[] = [];
  let refused = 0;
  for (const offer of offers) {
    const costUnits = offer.costUnits ?? 1;
    const evaluation = evaluateGcra(parameters, tat, offer.atUs, costUnits);
    if (evaluation.allowed) {
      admitted.push({ atUs: offer.atUs, costUnits });
      tat = evaluation.theoreticalArrivalUs;
    } else {
      refused += 1;
    }
  }
  return { admitted, refused, finalTat: tat ?? 0 };
}

/**
 * The GCRA arrival envelope `A(delta) <= B + r * delta`, checked in integer
 * arithmetic over every interval that starts and ends on an admission.
 */
function expectArrivalEnvelope(
  parameters: GcraParameters,
  admitted: readonly Admission[],
): void {
  const { burstUnits, limit } = parameters;
  let violations = 0;
  for (const [startIndex, start] of admitted.entries()) {
    let units = 0;
    for (let endIndex = startIndex; endIndex < admitted.length; endIndex += 1) {
      const end = admitted[endIndex];
      if (end === undefined) continue;
      units += end.costUnits;
      const excess = units - burstUnits;
      if (
        excess > 0 &&
        excess * RATE_WINDOW_US > limit * (end.atUs - start.atUs)
      ) {
        violations += 1;
      }
    }
  }
  expect(violations).toBe(0);
}

describe('gcraParameters', () => {
  it('derives emission interval and tolerance from the per-minute limit', () => {
    expect(gcraParameters(5)).toEqual({
      limit: 5,
      burstUnits: 5,
      emissionIntervalUs: 12_000_000,
      toleranceUs: 48_000_000,
    });
    expect(gcraParameters(600)).toEqual({
      limit: 600,
      burstUnits: 600,
      emissionIntervalUs: 100_000,
      toleranceUs: 59_900_000,
    });
    expect(gcraParameters(5, 2)).toMatchObject({
      burstUnits: 2,
      emissionIntervalUs: 12_000_000,
      toleranceUs: 12_000_000,
    });
  });

  it('rounds a non-divisible emission interval up so the sustained rate never exceeds the limit', () => {
    const parameters = gcraParameters(7);
    expect(parameters.emissionIntervalUs).toBe(8_571_429);
    expect(7 * parameters.emissionIntervalUs).toBeGreaterThanOrEqual(
      RATE_WINDOW_US,
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid limit %p',
    (limit) => {
      expect(() => gcraParameters(limit)).toThrow(RangeError);
    },
  );

  it.each([0, -1, 1.5, Number.NaN])(
    'rejects an invalid burst %p',
    (burstUnits) => {
      expect(() => gcraParameters(5, burstUnits)).toThrow(RangeError);
    },
  );

  it('refuses a burst larger than the declared minute allowance', () => {
    expect(() => gcraParameters(5, 6)).toThrow(RangeError);
  });
});

describe('evaluateGcra deterministic traces', () => {
  it('admits a fresh key its burst and then paces one request per emission interval', () => {
    const parameters = gcraParameters(5);
    let tat: number | undefined;
    for (let index = 0; index < 5; index += 1) {
      const evaluation = evaluateGcra(parameters, tat, T0_US);
      expect(evaluation.allowed).toBe(true);
      expect(evaluation.standing).toEqual({
        limit: 5,
        remaining: 4 - index,
        resetInMs: 12_000 * (index + 1),
      });
      tat = evaluation.theoreticalArrivalUs;
    }

    const refused = evaluateGcra(parameters, tat, T0_US);
    expect(refused).toMatchObject({
      allowed: false,
      retryInUs: 12_000_000,
      theoreticalArrivalUs: tat,
    });
    expect(evaluateGcra(parameters, tat, T0_US + 4_000_000)).toMatchObject({
      allowed: false,
      retryInUs: 8_000_000,
      theoreticalArrivalUs: tat,
    });
    expect(evaluateGcra(parameters, tat, T0_US + 12_000_000).allowed).toBe(
      true,
    );
  });

  it('does not admit the fixed-window boundary burst across an individual key boundary', () => {
    const keyId = 'ak_boundary';
    const offsetMs = stableOffsetMs(keyId, RATE_WINDOW_MS);
    const boundaryMs =
      Math.ceil((NOW_MS - offsetMs) / RATE_WINDOW_MS) * RATE_WINDOW_MS +
      offsetMs;
    const before = boundaryMs - 1;
    expect(rateLimitWindow(keyId, before).index).toBe(
      rateLimitWindow(keyId, boundaryMs).index - 1,
    );

    // Current fixed-window policy: five at boundary - 1 ms, five more at the boundary.
    let fixedAdmitted = 0;
    for (const at of [before, boundaryMs]) {
      const window = rateLimitWindow(keyId, at);
      for (let count = 1; count <= 6; count += 1) {
        if (rateLimitDecision(5, count, window, () => 0).allowed) {
          fixedAdmitted += 1;
        }
      }
    }
    expect(fixedAdmitted).toBe(10);

    // GCRA with B = limit admits five in the same span and refuses the boundary burst.
    const parameters = gcraParameters(5);
    const offers: Offer[] = [
      ...Array.from({ length: 5 }, () => ({
        atUs: before * 1_000,
      })),
      ...Array.from({ length: 5 }, () => ({
        atUs: boundaryMs * 1_000,
      })),
    ];
    const gcra = simulate(parameters, offers);
    expect(gcra.admitted).toHaveLength(5);
    expect(gcra.refused).toBe(5);
    expectArrivalEnvelope(parameters, gcra.admitted);
  });

  it('holds the long-run rate and the arrival envelope under a steady short-interval offer', () => {
    const parameters = gcraParameters(60);
    const offers: Offer[] = [];
    for (let index = 0; index < 60; index += 1) {
      offers.push({ atUs: T0_US });
    }
    for (let elapsedMs = 250; elapsedMs <= 600_000; elapsedMs += 250) {
      offers.push({ atUs: T0_US + elapsedMs * 1_000 });
    }

    const { admitted, refused } = simulate(parameters, offers);
    expect(admitted).toHaveLength(660);
    expect(refused).toBe(offers.length - 660);
    expectArrivalEnvelope(parameters, admitted);

    const first = admitted[0];
    const last = admitted[admitted.length - 1];
    expect(first?.atUs).toBe(T0_US);
    expect(last?.atUs).toBe(T0_US + 600_000 * 1_000);
    const postBurst = admitted.slice(60);
    const gaps = postBurst.flatMap((current, index) => {
      const previous = index === 0 ? admitted[59] : postBurst[index - 1];
      return previous === undefined ? [] : [current.atUs - previous.atUs];
    });
    expect(gaps).toHaveLength(600);
    expect(gaps.every((gap) => gap >= 1_000_000)).toBe(true);
  });

  it('shares one allowance across interleaved callers at the same instant', () => {
    const parameters = gcraParameters(10);
    const offers: Offer[] = [];
    for (let index = 0; index < 20; index += 1) {
      offers.push({ atUs: T0_US });
      offers.push({ atUs: T0_US });
    }
    const { admitted, refused } = simulate(parameters, offers);
    expect(admitted).toHaveLength(10);
    expect(refused).toBe(30);
  });

  it('keeps the arrival envelope under an adversarial pseudo-random offer', () => {
    const parameters = gcraParameters(10);
    let seed = 0x9e3779b9;
    const next = (): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed;
    };
    const offers: Offer[] = [];
    let elapsedUs = 0;
    for (let index = 0; index < 2_000; index += 1) {
      elapsedUs += 50_000 + (next() % 1_500_000);
      offers.push({ atUs: T0_US + elapsedUs });
    }
    const { admitted } = simulate(parameters, offers);
    expect(admitted.length).toBeGreaterThan(0);
    expectArrivalEnvelope(parameters, admitted);
  });

  it('counts weighted costs in units and refuses a cost above the burst as invalid input', () => {
    const parameters = gcraParameters(5);
    const first = evaluateGcra(parameters, undefined, T0_US, 2);
    expect(first).toMatchObject({
      allowed: true,
      theoreticalArrivalUs: T0_US + 2 * 12_000_000,
      standing: { remaining: 3 },
    });
    const second = evaluateGcra(
      parameters,
      first.theoreticalArrivalUs,
      T0_US,
      2,
    );
    expect(second).toMatchObject({
      allowed: true,
      theoreticalArrivalUs: T0_US + 4 * 12_000_000,
      standing: { remaining: 1 },
    });
    const third = evaluateGcra(
      parameters,
      second.theoreticalArrivalUs,
      T0_US,
      2,
    );
    expect(third).toMatchObject({
      allowed: false,
      retryInUs: 12_000_000,
      theoreticalArrivalUs: second.theoreticalArrivalUs,
      standing: { remaining: 1 },
    });
    const fourth = evaluateGcra(
      parameters,
      second.theoreticalArrivalUs,
      T0_US,
      1,
    );
    expect(fourth).toMatchObject({
      allowed: true,
      standing: { remaining: 0 },
    });

    const fullBurst = evaluateGcra(parameters, undefined, T0_US, 5);
    expect(fullBurst).toMatchObject({
      allowed: true,
      standing: { remaining: 0 },
    });
    expect(() => evaluateGcra(parameters, undefined, T0_US, 6)).toThrow(
      RangeError,
    );

    const weighted = simulate(parameters, [
      { atUs: T0_US, costUnits: 2 },
      { atUs: T0_US, costUnits: 2 },
      { atUs: T0_US, costUnits: 2 },
      { atUs: T0_US, costUnits: 1 },
      { atUs: T0_US + 6_000_000, costUnits: 3 },
      { atUs: T0_US + 6_000_000, costUnits: 1 },
      { atUs: T0_US + 12_000_000, costUnits: 1 },
    ]);
    expect(weighted.admitted).toHaveLength(4);
    expectArrivalEnvelope(parameters, weighted.admitted);
  });

  it('does not advance the TAT on repeated refusals', () => {
    const parameters = gcraParameters(5);
    const burst = simulate(
      parameters,
      Array.from({ length: 5 }, () => ({ atUs: T0_US })),
    );
    expect(burst.admitted).toHaveLength(5);
    const tatAfterBurst = burst.finalTat;

    let tat = tatAfterBurst;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const nowUs = T0_US + attempt * 24_000;
      const evaluation = evaluateGcra(parameters, tat, nowUs);
      expect(evaluation.allowed).toBe(false);
      expect(evaluation.theoreticalArrivalUs).toBe(tatAfterBurst);
      expect(evaluation.retryInUs).toBe(tatAfterBurst - 48_000_000 - nowUs);
      tat = evaluation.theoreticalArrivalUs;
    }

    const admittedAtTat = evaluateGcra(parameters, tat, tatAfterBurst);
    expect(admittedAtTat.allowed).toBe(true);
  });

  it('treats a missing state as equivalent once the retained TAT is not ahead of now', () => {
    const parameters = gcraParameters(5);
    const burst = simulate(
      parameters,
      Array.from({ length: 5 }, () => ({ atUs: T0_US })),
    );
    const retainedTat = burst.finalTat;

    for (const nowUs of [retainedTat, retainedTat + 123_456]) {
      expect(evaluateGcra(parameters, retainedTat, nowUs)).toEqual(
        evaluateGcra(parameters, undefined, nowUs),
      );
    }
    expect(evaluateGcra(parameters, retainedTat, retainedTat - 1)).not.toEqual(
      evaluateGcra(parameters, undefined, retainedTat - 1),
    );
  });
});

describe('gcraRateLimitDecision', () => {
  it('maps an admission to the standing contract without a retry hint', () => {
    const evaluation = evaluateGcra(gcraParameters(5), undefined, T0_US);
    expect(gcraRateLimitDecision(evaluation, () => 0.5)).toEqual({
      allowed: true,
      standing: { limit: 5, remaining: 4, resetInMs: 12_000 },
    });
  });

  it('rounds the retry wait up to whole milliseconds and keeps the existing jitter spread', () => {
    const parameters = gcraParameters(5);
    const burst = simulate(
      parameters,
      Array.from({ length: 5 }, () => ({ atUs: T0_US })),
    );
    const evaluation = evaluateGcra(parameters, burst.finalTat, T0_US + 1);
    expect(evaluation.retryInUs).toBe(12_000_000 - 1);

    expect(gcraRateLimitDecision(evaluation, () => 0)).toEqual({
      allowed: false,
      retryAfterMs: 12_000,
      standing: evaluation.standing,
    });
    expect(gcraRateLimitDecision(evaluation, () => 0.999)).toEqual({
      allowed: false,
      retryAfterMs: 12_999,
      standing: evaluation.standing,
    });
  });

  it('rounds a sub-millisecond wait up and bounds the standing fields', () => {
    const parameters = gcraParameters(600);
    const burst = simulate(
      parameters,
      Array.from({ length: 600 }, () => ({ atUs: T0_US })),
    );
    const evaluation = evaluateGcra(
      parameters,
      burst.finalTat,
      burst.finalTat - parameters.toleranceUs - 1,
    );
    expect(evaluation.allowed).toBe(false);
    expect(evaluation.retryInUs).toBe(1);
    expect(gcraRateLimitDecision(evaluation, () => 0).retryAfterMs).toBe(1);
    expect(evaluation.standing.remaining).toBeGreaterThanOrEqual(0);
    expect(evaluation.standing.remaining).toBeLessThanOrEqual(600);
    expect(evaluation.standing.resetInMs).toBeGreaterThanOrEqual(1);
    expect(evaluation.standing.resetInMs).toBeLessThanOrEqual(RATE_WINDOW_MS);
  });
});
