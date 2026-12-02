export type EmailDailySendBudgetCategory =
  | 'invitation'
  | 'priority'
  | 'password_reset';

export interface EmailDailySendBudgetLimits {
  readonly dailyBudget: number;
  readonly invitationBudget: number;
}

export type EmailDailyBudgetReservation =
  | { readonly reserved: true }
  | { readonly reserved: false; readonly retryAfterMs: number };

export interface EmailDailySendBudgetSample {
  readonly used: number;
  readonly limit: number;
}

export interface EmailDailySendBudgetUsage extends EmailDailySendBudgetSample {
  readonly shared: EmailDailySendBudgetSample;
  readonly passwordResetReserve: EmailDailySendBudgetSample;
}

export interface EmailDailySendBudgetPort {
  reserve(
    category: EmailDailySendBudgetCategory,
  ): Promise<EmailDailyBudgetReservation>;
  usage(): Promise<EmailDailySendBudgetUsage>;
}

export const EMAIL_DAILY_SEND_BUDGET = Symbol('EMAIL_DAILY_SEND_BUDGET');
