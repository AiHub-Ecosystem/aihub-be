import {
  emailDailySendBudgetCategory,
  emailDailySendBudgetLimits,
  emailDailySendBudgetUsage,
} from './email-send-daily-budget.policy';

describe('email daily send budget policy', () => {
  it('rounds down the 80 percent invitation cutoff', () => {
    expect(emailDailySendBudgetLimits(10)).toEqual({
      dailyBudget: 10,
      invitationBudget: 8,
    });
    expect(emailDailySendBudgetLimits(1)).toEqual({
      dailyBudget: 1,
      invitationBudget: 0,
    });
  });

  it('rounds up the reset reserve and counts overflow in the shared share', () => {
    expect(
      emailDailySendBudgetUsage(emailDailySendBudgetLimits(11), 8, 3),
    ).toEqual({
      used: 8,
      limit: 11,
      shared: { used: 6, limit: 9 },
      passwordResetReserve: { used: 2, limit: 2 },
    });
    expect(
      emailDailySendBudgetUsage(emailDailySendBudgetLimits(1), 0, 0),
    ).toMatchObject({
      shared: { used: 0, limit: 0 },
      passwordResetReserve: { used: 0, limit: 1 },
    });
  });

  it('classifies organization invitations and notices as non-priority mail', () => {
    expect(emailDailySendBudgetCategory('organization_invite_email')).toBe(
      'invitation',
    );
    // ADR-0120: a notice gives way to recovery mail before anything else does.
    expect(
      emailDailySendBudgetCategory('api_key_near_expiry_notification'),
    ).toBe('invitation');
    expect(emailDailySendBudgetCategory('password_reset_email')).toBe(
      'password_reset',
    );
    expect(emailDailySendBudgetCategory('verification_email')).toBe('priority');
  });
});
