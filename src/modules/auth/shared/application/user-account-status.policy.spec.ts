import {
  closeDecision,
  disableDecision,
  reopenVerificationDecision,
  restoreDecision,
} from './user-account-status.policy';

describe('User Account status acts (ADR-0158, ADR-0210, ADR-0272)', () => {
  const proof = new Date('2026-01-01T00:00:00.000Z');

  it('lets restore reverse only a disable of an account with email verification proof', () => {
    expect(restoreDecision('disabled', proof)).toBe('apply');
    expect(restoreDecision('disabled', null)).toBe('unverified');
    expect(restoreDecision('active', null)).toBe('unchanged');
    expect(restoreDecision('active', proof)).toBe('unchanged');
    expect(restoreDecision('pending_verification', null)).toBe('refuse');
    expect(restoreDecision('closed', proof)).toBe('refuse');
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

  it('reopens verification only for a disabled account without proof', () => {
    expect(reopenVerificationDecision('disabled', null)).toBe('apply');
    expect(reopenVerificationDecision('disabled', proof)).toBe('refuse');
    expect(reopenVerificationDecision('active', null)).toBe('refuse');
    expect(reopenVerificationDecision('pending_verification', null)).toBe(
      'refuse',
    );
    expect(reopenVerificationDecision('closed', null)).toBe('refuse');
  });
});
