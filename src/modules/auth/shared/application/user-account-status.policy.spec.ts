import {
  closeDecision,
  disableDecision,
  restoreDecision,
} from './user-account-status.policy';

describe('User Account status acts (ADR-0158, ADR-0210)', () => {
  it('lets restore reverse only a disable', () => {
    expect(restoreDecision('disabled')).toBe('apply');
    expect(restoreDecision('active')).toBe('unchanged');
    expect(restoreDecision('pending_verification')).toBe('refuse');
    expect(restoreDecision('closed')).toBe('refuse');
  });

  it('never disables a closed account', () => {
    expect(disableDecision('active')).toBe('apply');
    expect(disableDecision('pending_verification')).toBe('apply');
    expect(disableDecision('disabled')).toBe('unchanged');
    expect(disableDecision('closed')).toBe('refuse');
  });

  it('closes any other status once, and never the operator’s own account', () => {
    expect(closeDecision({ status: 'active', isActor: false })).toBe('close');
    expect(closeDecision({ status: 'disabled', isActor: false })).toBe('close');
    expect(
      closeDecision({ status: 'pending_verification', isActor: false }),
    ).toBe('close');
    expect(closeDecision({ status: 'closed', isActor: false })).toBe(
      'unchanged',
    );
    expect(closeDecision({ status: 'active', isActor: true })).toBe(
      'refuse_own_account',
    );
  });
});
