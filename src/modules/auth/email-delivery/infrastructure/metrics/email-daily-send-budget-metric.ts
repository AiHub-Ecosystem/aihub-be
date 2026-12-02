import { Gauge, type Registry } from '@prometheus-io/client';

import type { EmailDailySendBudgetUsage } from '@/modules/auth/email-delivery/application/email-send-daily-budget.port';

type Source = () => Promise<EmailDailySendBudgetUsage>;

export function registerEmailDailySendBudgetMetric(
  registry: Registry,
): (source: Source | undefined) => void {
  let source: Source | undefined;
  let pending: Promise<void> | undefined;
  const collect = (): Promise<void> | undefined => {
    const currentSource = source;
    if (currentSource === undefined) return;
    pending ??= (async () => {
      try {
        const sample = await currentSource();
        if (source !== currentSource) return;
        total.set({ measurement: 'used' }, sample.used);
        total.set({ measurement: 'limit' }, sample.limit);
        shares.set(
          { share: 'shared', measurement: 'used' },
          sample.shared.used,
        );
        shares.set(
          { share: 'shared', measurement: 'limit' },
          sample.shared.limit,
        );
        shares.set(
          { share: 'password_reset_reserve', measurement: 'used' },
          sample.passwordResetReserve.used,
        );
        shares.set(
          { share: 'password_reset_reserve', measurement: 'limit' },
          sample.passwordResetReserve.limit,
        );
      } catch {
        total.reset();
        shares.reset();
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  };

  const total = new Gauge({
    name: 'aihub_email_daily_send_budget',
    help: 'Current UTC-day Resend email reservations and configured budget.',
    labelNames: ['measurement'],
    registers: [registry],
    collect,
  });
  const shares = new Gauge({
    name: 'aihub_email_daily_send_budget_share',
    help: 'Current UTC-day Resend email reservations and limit per budget share.',
    labelNames: ['share', 'measurement'],
    registers: [registry],
    collect,
  });

  return (nextSource) => {
    source = nextSource;
    if (source === undefined) {
      total.reset();
      shares.reset();
    }
  };
}
