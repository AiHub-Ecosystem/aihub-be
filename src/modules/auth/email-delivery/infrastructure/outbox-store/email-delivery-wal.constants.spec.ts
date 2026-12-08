import {
  emailDeliveryWalSlot,
  emailWalHeartbeatIntervalMs,
  isWalLsn,
} from './email-delivery-wal.constants';

describe('emailDeliveryWalSlot', () => {
  it('uses different cluster-wide slot names for Production and Sandbox', () => {
    expect(emailDeliveryWalSlot('production')).toBe('aihub_email_delivery');
    expect(emailDeliveryWalSlot('sandbox')).toBe(
      'aihub_sandbox_email_delivery',
    );
  });
});

describe('emailWalHeartbeatIntervalMs', () => {
  it('beats every third of a timeout of at least three seconds, capped at ten', () => {
    expect(emailWalHeartbeatIntervalMs(6_000)).toBe(2_000);
    expect(emailWalHeartbeatIntervalMs(15_000)).toBe(5_000);
    expect(emailWalHeartbeatIntervalMs(60_000)).toBe(10_000);
  });

  it('beats every ten seconds when the server timeout is disabled', () => {
    expect(emailWalHeartbeatIntervalMs(0)).toBe(10_000);
  });

  it('refuses a timeout that cannot carry a safe schedule', () => {
    expect(emailWalHeartbeatIntervalMs(2_999)).toBeNull();
    expect(emailWalHeartbeatIntervalMs(-1)).toBeNull();
    expect(emailWalHeartbeatIntervalMs(Number.NaN)).toBeNull();
  });
});

describe('isWalLsn', () => {
  it('accepts only a well-formed position', () => {
    expect(isWalLsn('0/0000000A')).toBe(true);
    expect(isWalLsn('FF/FFFFFFFF')).toBe(true);
    expect(isWalLsn('0/00000000')).toBe(true);
    expect(isWalLsn(null)).toBe(false);
    expect(isWalLsn(undefined)).toBe(false);
    expect(isWalLsn('0')).toBe(false);
    expect(isWalLsn('not-an-lsn')).toBe(false);
  });
});
