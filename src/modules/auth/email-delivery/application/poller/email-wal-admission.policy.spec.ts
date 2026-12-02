import {
  EMAIL_WAL_ADMISSION_KINDS,
  MAX_PENDING_EMAIL_REQUESTS,
  MAX_ROUTINE_PENDING_EMAIL_REQUESTS,
  emailWalAdmissionClass,
  freeEmailWalPositions,
} from './email-wal-admission.policy';

describe('email WAL admission policy', () => {
  it('bounds pending work at 500, of which routine work holds at most 450', () => {
    expect(MAX_PENDING_EMAIL_REQUESTS).toBe(500);
    expect(MAX_ROUTINE_PENDING_EMAIL_REQUESTS).toBe(450);
  });

  it('keeps 50 positions for protected mail, with the final one only for reset', () => {
    const counts = { pending: 450, routine: 450 };

    expect(freeEmailWalPositions(counts, 'routine')).toBe(0);
    expect(freeEmailWalPositions(counts, 'protected')).toBe(49);
    expect(freeEmailWalPositions(counts, 'password_reset')).toBe(50);
  });

  it('leaves the final pending position available for password reset', () => {
    const counts = { pending: 499, routine: 0 };

    expect(freeEmailWalPositions(counts, 'routine')).toBe(0);
    expect(freeEmailWalPositions(counts, 'protected')).toBe(0);
    expect(freeEmailWalPositions(counts, 'password_reset')).toBe(1);
  });

  it('does not let routine work borrow a reserved position', () => {
    expect(
      freeEmailWalPositions({ pending: 449, routine: 449 }, 'routine'),
    ).toBe(1);
    expect(
      freeEmailWalPositions({ pending: 480, routine: 440 }, 'routine'),
    ).toBe(10);
    expect(
      freeEmailWalPositions({ pending: 495, routine: 400 }, 'routine'),
    ).toBe(4);
  });

  it('lets reset use any free position, never past 500', () => {
    expect(
      freeEmailWalPositions({ pending: 10, routine: 0 }, 'password_reset'),
    ).toBe(490);
    expect(
      freeEmailWalPositions({ pending: 500, routine: 0 }, 'password_reset'),
    ).toBe(0);
  });

  it('protects reset, verification and account security notices only', () => {
    expect(EMAIL_WAL_ADMISSION_KINDS.password_reset).toEqual([
      'password_reset_email',
    ]);
    expect([...EMAIL_WAL_ADMISSION_KINDS.protected].sort()).toEqual([
      'account_closure_confirmation_email',
      'mfa_enabled_notification',
      'mfa_recovery_codes_regenerated_notification',
      'mfa_removed_notification',
      'password_changed_notification',
      'verification_email',
    ]);
    expect([...EMAIL_WAL_ADMISSION_KINDS.routine].sort()).toEqual([
      'api_key_near_expiry_notification',
      'organization_invite_email',
    ]);
    expect(emailWalAdmissionClass('password_reset_email')).toBe(
      'password_reset',
    );
    expect(emailWalAdmissionClass('verification_email')).toBe('protected');
    expect(emailWalAdmissionClass('organization_invite_email')).toBe('routine');
    expect(emailWalAdmissionClass('future_notice_kind')).toBe('routine');
    expect(emailWalAdmissionClass(undefined)).toBe('routine');
  });
});
