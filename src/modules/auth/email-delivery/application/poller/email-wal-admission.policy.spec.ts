import {
  MAX_PENDING_EMAIL_REQUESTS,
  MAX_ROUTINE_PENDING_EMAIL_REQUESTS,
  PROTECTED_EMAIL_KINDS,
  ROUTINE_EMAIL_KINDS,
  freeEmailWalPositions,
  isProtectedEmailKind,
} from './email-wal-admission.policy';

describe('email WAL admission policy', () => {
  it('bounds pending work at 500, of which routine work holds at most 450', () => {
    expect(MAX_PENDING_EMAIL_REQUESTS).toBe(500);
    expect(MAX_ROUTINE_PENDING_EMAIL_REQUESTS).toBe(450);
  });

  it('keeps 50 positions for protected kinds once routine work holds 450', () => {
    const counts = { pending: 450, routine: 450 };

    expect(freeEmailWalPositions(counts, false)).toBe(0);
    expect(freeEmailWalPositions(counts, true)).toBe(50);
  });

  it('does not let routine work borrow a reserved position', () => {
    expect(freeEmailWalPositions({ pending: 449, routine: 449 }, false)).toBe(
      1,
    );
    expect(freeEmailWalPositions({ pending: 480, routine: 440 }, false)).toBe(
      10,
    );
    expect(freeEmailWalPositions({ pending: 495, routine: 400 }, false)).toBe(
      5,
    );
  });

  it('lets protected kinds use any free position, never past 500', () => {
    expect(freeEmailWalPositions({ pending: 10, routine: 0 }, true)).toBe(490);
    expect(freeEmailWalPositions({ pending: 500, routine: 0 }, true)).toBe(0);
    expect(freeEmailWalPositions({ pending: 500, routine: 0 }, false)).toBe(0);
  });

  it('protects reset, verification and account security notices only', () => {
    expect([...PROTECTED_EMAIL_KINDS].sort()).toEqual([
      'account_closure_confirmation_email',
      'mfa_enabled_notification',
      'mfa_recovery_codes_regenerated_notification',
      'mfa_removed_notification',
      'password_changed_notification',
      'password_reset_email',
      'verification_email',
    ]);
    expect([...ROUTINE_EMAIL_KINDS].sort()).toEqual([
      'api_key_near_expiry_notification',
      'organization_invite_email',
    ]);
    expect(isProtectedEmailKind('password_reset_email')).toBe(true);
    expect(isProtectedEmailKind('organization_invite_email')).toBe(false);
    expect(isProtectedEmailKind('future_notice_kind')).toBe(false);
    expect(isProtectedEmailKind(undefined)).toBe(false);
  });
});
