import { Gauge, type Registry } from '@prometheus-io/client';

import type { EmailDailySendBudgetUsage } from '@/modules/auth/email-delivery/application/ports/email-send-daily-budget.port';

import { createSingleFlightMetric } from './single-flight-metric';

type Source = () => Promise<EmailDailySendBudgetUsage>;

export function registerEmailDailySendBudgetMetric(
  registry: Registry,
): (source: Source | undefined) => void {
  const metric = createSingleFlightMetric<EmailDailySendBudgetUsage>({
    collectSample: (sample) => {
      total.set({ measurement: 'used' }, sample.used);
      total.set({ measurement: 'limit' }, sample.limit);
      shares.set({ share: 'shared', measurement: 'used' }, sample.shared.used);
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
    },
    reset: () => {
      total.reset();
      shares.reset();
    },
  });

  const total = new Gauge({
    name: 'aihub_email_daily_send_budget',
    help: 'Current UTC-day Resend email reservations and configured budget.',
    labelNames: ['measurement'],
    registers: [registry],
    collect: metric.collect,
  });
  const shares = new Gauge({
    name: 'aihub_email_daily_send_budget_share',
    help: 'Current UTC-day Resend email reservations and limit per budget share.',
    labelNames: ['share', 'measurement'],
    registers: [registry],
    collect: metric.collect,
  });

  return metric.setSource;
}
