ALTER TABLE email_daily_send_budgets
  ADD COLUMN password_reset_budget_date date,
  ADD COLUMN password_reset_reserved_sends bigint NOT NULL DEFAULT 0
    CHECK (password_reset_reserved_sends >= 0);
