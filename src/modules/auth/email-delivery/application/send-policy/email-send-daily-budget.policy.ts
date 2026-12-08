import { EMAIL_KIND_POLICIES } from '@/modules/auth/email-delivery/application/email-kind-handler.registry';
import type { EmailDeliveryKind } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import type {
  EmailDailySendBudgetCategory,
  EmailDailySendBudgetLimits,
  EmailDailySendBudgetUsage,
} from '@/modules/auth/email-delivery/application/ports/email-send-daily-budget.port';

export const PASSWORD_RESET_RESERVE_DIVISOR = 2;

export function emailDailySendBudgetLimits(
  dailyBudget: number,
): EmailDailySendBudgetLimits {
  return {
    dailyBudget,
    invitationBudget: Math.floor(dailyBudget * 0.8),
  };
}

export function emailDailySendBudgetCategory(
  kind: EmailDeliveryKind,
): EmailDailySendBudgetCategory {
  return EMAIL_KIND_POLICIES[kind].dailyBudgetBucket;
}

export function emailDailySendBudgetUsage(
  limits: EmailDailySendBudgetLimits,
  used: number,
  resetSends: number,
): EmailDailySendBudgetUsage {
  const resetLimit = Math.ceil(
    (limits.dailyBudget - limits.invitationBudget) /
      PASSWORD_RESET_RESERVE_DIVISOR,
  );
  const resetUsed = Math.min(resetSends, resetLimit);
  return {
    used,
    limit: limits.dailyBudget,
    shared: { used: used - resetUsed, limit: limits.dailyBudget - resetLimit },
    passwordResetReserve: { used: resetUsed, limit: resetLimit },
  };
}
