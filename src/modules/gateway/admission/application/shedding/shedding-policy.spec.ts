import { SHEDDING_POLICY, SheddingPolicy } from './shedding-policy';

const { recoverAfterMs, recoverBelow } = SHEDDING_POLICY;

function busy(utilization: number, starved = false) {
  return { utilization, starved };
}

describe('SheddingPolicy', () => {
  it('does not shed because slots are full', () => {
    const policy = new SheddingPolicy();

    expect(policy.observe(busy(1), 0)).toBe(0);
    expect(policy.observe(busy(2), 60_000)).toBe(0);
  });

  it('sheds at once when an Organization within its share is not served', () => {
    const policy = new SheddingPolicy();

    expect(policy.observe(busy(1, true), 0)).toBe(1);
  });

  it('recovers only after the whole window below the recovery share', () => {
    const policy = new SheddingPolicy();
    policy.observe(busy(1, true), 0);

    expect(policy.observe(busy(0.4), 1_000)).toBe(1);
    // Reaching the recovery share exactly restarts the window.
    expect(policy.observe(busy(recoverBelow), 15_000)).toBe(1);
    expect(policy.observe(busy(0.4), 16_000)).toBe(1);
    expect(policy.observe(busy(0.4), 1_000 + recoverAfterMs)).toBe(1);
    expect(policy.observe(busy(0.4), 16_000 + recoverAfterMs - 1)).toBe(1);
    expect(policy.observe(busy(0.4), 16_000 + recoverAfterMs)).toBe(0);
  });

  it('restarts the recovery window when another wait is not served', () => {
    const policy = new SheddingPolicy();
    policy.observe(busy(1, true), 0);
    policy.observe(busy(0.4), 1_000);

    expect(policy.observe(busy(0.4, true), 1_000 + recoverAfterMs)).toBe(1);
    expect(policy.observe(busy(0.4), 2_000 + recoverAfterMs)).toBe(1);
    expect(policy.observe(busy(0.4), 2_000 + 2 * recoverAfterMs)).toBe(0);
  });

  it('never recovers on samples that are not a number', () => {
    const policy = new SheddingPolicy();
    expect(policy.observe(busy(Number.NaN), 0)).toBe(0);
    policy.observe(busy(1, true), 1_000);
    policy.observe(busy(Number.NaN), 2_000);
    expect(policy.observe(busy(Number.NaN), 2_000 + recoverAfterMs)).toBe(1);
  });
});
