import { SHEDDING_POLICY, SheddingPolicy } from './shedding-policy';

describe('SheddingPolicy', () => {
  it('sheds the lowest tier first and both tiers at full utilization', () => {
    const policy = new SheddingPolicy();

    expect(policy.observe(0.5, 0)).toBe(0);
    expect(policy.observe(SHEDDING_POLICY.enterShedLevel1, 1_000)).toBe(1);
    expect(policy.observe(SHEDDING_POLICY.enterShedLevel2, 2_000)).toBe(2);
  });

  it('never escalates two tiers in the same second', () => {
    const policy = new SheddingPolicy();

    expect(policy.observe(0.95, 0)).toBe(1);
    expect(policy.observe(2, 100)).toBe(1);
    expect(policy.observe(2, 1_000)).toBe(2);
  });

  it('holds a tier until the host stays below the recovery share for the window', () => {
    const policy = new SheddingPolicy();
    // Full utilization right after a cold start escalates one tier at a time.
    expect(policy.observe(1, 0)).toBe(1);
    expect(policy.observe(1, 1_000)).toBe(2);

    // A single dip between two spikes does not restore anything.
    expect(policy.observe(0.4, 2_000)).toBe(2);
    expect(policy.observe(0.9, 3_000)).toBe(2);

    // A sustained window restores one tier, not both.
    expect(policy.observe(0.4, 4_000)).toBe(2);
    expect(policy.observe(0.4, 4_000 + SHEDDING_POLICY.recoverAfterMs)).toBe(1);
    // Restoring a tier restarts the window: the next one needs its own 20 s.
    expect(
      policy.observe(0.4, 4_000 + SHEDDING_POLICY.recoverAfterMs + 1_000),
    ).toBe(1);
    expect(
      policy.observe(0.4, 4_000 + 2 * SHEDDING_POLICY.recoverAfterMs),
    ).toBe(0);
  });

  it('restarts the recovery window when load returns', () => {
    const policy = new SheddingPolicy();
    expect(policy.observe(1, 0)).toBe(1);
    expect(policy.observe(1, 1_000)).toBe(2);
    expect(policy.observe(0.5, 2_000)).toBe(2);
    expect(policy.observe(0.8, 10_000)).toBe(2);
    expect(policy.observe(0.5, 11_000)).toBe(2);
    expect(policy.observe(0.5, 2_000 + SHEDDING_POLICY.recoverAfterMs)).toBe(2);
    expect(policy.observe(0.5, 11_000 + SHEDDING_POLICY.recoverAfterMs)).toBe(
      1,
    );

    // Reaching recoverBelow exactly holds the recovery timer reset as well.
    expect(policy.observe(0.5, 32_000)).toBe(1);
    expect(policy.observe(SHEDDING_POLICY.recoverBelow, 40_000)).toBe(1);
    expect(policy.observe(0.5, 41_000)).toBe(1);
    expect(policy.observe(0.5, 32_000 + SHEDDING_POLICY.recoverAfterMs)).toBe(
      1,
    );
    expect(policy.observe(0.5, 41_000 + SHEDDING_POLICY.recoverAfterMs)).toBe(
      0,
    );
  });

  it('resets the recovery window when utilization returns to the current tier and does not reset escalation cooldown on steady load', () => {
    const policy = new SheddingPolicy();
    expect(policy.observe(SHEDDING_POLICY.enterShedLevel1, 0)).toBe(1);
    expect(policy.observe(0.5, 1_000)).toBe(1);
    // Holding at tier 1 clears belowSince without treating steady load as an escalation.
    expect(policy.observe(SHEDDING_POLICY.enterShedLevel1, 1_500)).toBe(1);
    expect(policy.observe(SHEDDING_POLICY.enterShedLevel2, 2_000)).toBe(2);

    const steadyRecovery = new SheddingPolicy();
    expect(steadyRecovery.observe(SHEDDING_POLICY.enterShedLevel1, 0)).toBe(1);
    expect(steadyRecovery.observe(0.5, 1_000)).toBe(1);
    expect(
      steadyRecovery.observe(SHEDDING_POLICY.enterShedLevel1, 15_000),
    ).toBe(1);
    expect(steadyRecovery.observe(0.5, 16_000)).toBe(1);
    expect(
      steadyRecovery.observe(0.5, 1_000 + SHEDDING_POLICY.recoverAfterMs),
    ).toBe(1);
    expect(
      steadyRecovery.observe(0.5, 16_000 + SHEDDING_POLICY.recoverAfterMs),
    ).toBe(0);
  });

  it('ignores a non-finite sample', () => {
    const policy = new SheddingPolicy();
    expect(policy.observe(Number.NaN, 0)).toBe(0);
    expect(policy.observe(Number.POSITIVE_INFINITY, 1_000)).toBe(0);
  });
});
