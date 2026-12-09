import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  EmailDailyBudgetReservation,
  EmailDailySendBudgetCategory,
  EmailDailySendBudgetLimits,
  EmailDailySendBudgetPort,
  EmailDailySendBudgetUsage,
} from '@/modules/auth/email-delivery/application/ports/email-send-daily-budget.port';
import {
  PASSWORD_RESET_RESERVE_DIVISOR,
  emailDailySendBudgetUsage,
} from '@/modules/auth/email-delivery/application/send-policy/email-send-daily-budget.policy';
import type { PrismaPool } from '@/modules/persistence/persistence.module';

// Apply the policy to effective limits while the upsert holds the row lock.
const PASSWORD_RESET_RESERVE_SQL =
  '(daily_budget - invitation_budget + $4::bigint - 1) / $4::bigint';

// The previous release advances budget_date independently of the reset counter.
const CURRENT_RESET_RESERVATIONS_SQL = `
  CASE WHEN budget.budget_date = EXCLUDED.budget_date
        AND budget.password_reset_budget_date = EXCLUDED.budget_date
    THEN budget.password_reset_reserved_sends
    ELSE 0
  END`;

export const EMAIL_DAILY_SEND_BUDGET_SQL = `
WITH today AS (
  SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS budget_date,
    $2::bigint AS daily_budget, $3::bigint AS invitation_budget
), reservation AS (
  INSERT INTO email_daily_send_budgets AS budget (
    id, budget_date, daily_budget, invitation_budget, reserved_sends,
    password_reset_budget_date, password_reset_reserved_sends
  )
  SELECT 1, budget_date, daily_budget, invitation_budget, 1,
    budget_date, ($1::text = 'password_reset')::integer
  FROM today
  WHERE CASE $1::text
    WHEN 'invitation' THEN invitation_budget
    WHEN 'password_reset' THEN daily_budget
    ELSE daily_budget - (${PASSWORD_RESET_RESERVE_SQL})
  END > 0
  ON CONFLICT (id) DO UPDATE SET
    budget_date = EXCLUDED.budget_date,
    daily_budget = CASE
      WHEN budget.budget_date = EXCLUDED.budget_date
        THEN LEAST(budget.daily_budget, EXCLUDED.daily_budget)
      ELSE EXCLUDED.daily_budget
    END,
    invitation_budget = CASE
      WHEN budget.budget_date = EXCLUDED.budget_date
        THEN LEAST(budget.invitation_budget, EXCLUDED.invitation_budget)
      ELSE EXCLUDED.invitation_budget
    END,
    reserved_sends = CASE
      WHEN budget.budget_date = EXCLUDED.budget_date THEN budget.reserved_sends + 1
      ELSE 1
    END,
    password_reset_budget_date = EXCLUDED.budget_date,
    password_reset_reserved_sends = EXCLUDED.password_reset_reserved_sends
      + (${CURRENT_RESET_RESERVATIONS_SQL})
  WHERE budget.budget_date < EXCLUDED.budget_date OR (
    budget.budget_date = EXCLUDED.budget_date AND (
      SELECT budget.reserved_sends < daily_budget AND CASE $1::text
        WHEN 'invitation' THEN budget.reserved_sends < invitation_budget
        WHEN 'password_reset' THEN true
        ELSE budget.reserved_sends + GREATEST(
          (${PASSWORD_RESET_RESERVE_SQL}) - (${CURRENT_RESET_RESERVATIONS_SQL}), 0
        ) < daily_budget
      END
      FROM (
        SELECT LEAST(budget.daily_budget, EXCLUDED.daily_budget) AS daily_budget,
          LEAST(budget.invitation_budget, EXCLUDED.invitation_budget) AS invitation_budget
      ) AS limits
    )
  )
  RETURNING 1
)
SELECT EXISTS(SELECT 1 FROM reservation) AS reserved,
  GREATEST(
    1,
    CEIL(EXTRACT(EPOCH FROM (
      ((SELECT budget_date + 1 FROM today)::timestamp AT TIME ZONE 'UTC')
        - statement_timestamp()
    )) * 1000)::bigint
  ) AS retry_after_ms
`;

function rowProperty(value: unknown, property: string): unknown {
  return isRecord(value) ? Reflect.get(value, property) : undefined;
}

function safeNonnegativeInteger(value: unknown): number | undefined {
  if (
    (typeof value !== 'number' &&
      (typeof value !== 'string' || !/^\d+$/.test(value))) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < 0
  ) {
    return undefined;
  }
  return Number(value);
}

function mapReservationRow(value: unknown):
  | {
      readonly reserved: boolean;
      readonly retryAfterMs: number;
    }
  | undefined {
  const reserved = rowProperty(value, 'reserved');
  const retryAfterMs = safeNonnegativeInteger(
    rowProperty(value, 'retry_after_ms'),
  );
  if (typeof reserved !== 'boolean' || retryAfterMs === undefined) {
    return undefined;
  }
  return { reserved, retryAfterMs };
}

function mapUsageRow(value: unknown): EmailDailySendBudgetUsage | undefined {
  const used = safeNonnegativeInteger(rowProperty(value, 'used'));
  const dailyBudget = safeNonnegativeInteger(
    rowProperty(value, 'daily_budget'),
  );
  const invitationBudget = safeNonnegativeInteger(
    rowProperty(value, 'invitation_budget'),
  );
  const resetSends = safeNonnegativeInteger(rowProperty(value, 'reset_sends'));
  if (
    used === undefined ||
    dailyBudget === undefined ||
    invitationBudget === undefined ||
    resetSends === undefined ||
    resetSends > used ||
    invitationBudget > dailyBudget
  )
    return undefined;
  return emailDailySendBudgetUsage(
    { dailyBudget, invitationBudget },
    used,
    resetSends,
  );
}

export class PostgresEmailDailySendBudget implements EmailDailySendBudgetPort {
  constructor(
    private readonly getPool: () => PrismaPool,
    private readonly limits: EmailDailySendBudgetLimits,
  ) {}

  async reserve(
    category: EmailDailySendBudgetCategory,
  ): Promise<EmailDailyBudgetReservation> {
    const result = await this.getPool().query({
      text: EMAIL_DAILY_SEND_BUDGET_SQL,
      values: [
        category,
        this.limits.dailyBudget,
        this.limits.invitationBudget,
        PASSWORD_RESET_RESERVE_DIVISOR,
      ],
    });
    const row = mapReservationRow(result.rows[0]);
    if (row === undefined) {
      return { reserved: false, retryAfterMs: 5_000 };
    }
    return row.reserved
      ? { reserved: true }
      : { reserved: false, retryAfterMs: row.retryAfterMs };
  }

  async usage(): Promise<EmailDailySendBudgetUsage> {
    const result = await this.getPool().query({
      text: `
        WITH today AS (
          SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS budget_date
        )
        SELECT COALESCE(budget.reserved_sends, 0) AS used,
          LEAST(budget.daily_budget, $1::bigint) AS daily_budget,
          LEAST(budget.invitation_budget, $2::bigint) AS invitation_budget,
          CASE WHEN budget.password_reset_budget_date = today.budget_date
            THEN budget.password_reset_reserved_sends ELSE 0 END AS reset_sends
        FROM today
        LEFT JOIN email_daily_send_budgets AS budget
          ON budget.id = 1 AND budget.budget_date = today.budget_date`,
      values: [this.limits.dailyBudget, this.limits.invitationBudget],
    });
    const row = mapUsageRow(result.rows[0]);
    if (row === undefined)
      throw internalError('email daily budget is unavailable');
    return row;
  }
}
