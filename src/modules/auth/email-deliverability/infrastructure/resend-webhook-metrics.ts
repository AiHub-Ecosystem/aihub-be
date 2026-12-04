import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

export type ResendWebhookClassification =
  | 'hard_bounce'
  | 'complaint'
  | 'unmatched';

const classificationTotal = new Counter({
  name: 'aihub_resend_webhook_classified_total',
  help: 'Verified Resend events classified for sender-reputation operations.',
  labelNames: ['classification'],
  registers: [registry],
});
const validWebhookTotal = new Counter({
  name: 'aihub_resend_webhook_valid_total',
  help: 'Verified and durably accepted Resend webhook deliveries.',
  registers: [registry],
});

for (const classification of [
  'hard_bounce',
  'complaint',
  'unmatched',
] as const) {
  classificationTotal.inc({ classification }, 0);
}

export function recordResendWebhookClassification(
  classification: ResendWebhookClassification,
): void {
  classificationTotal.inc({ classification });
}

export function recordResendWebhookValid(): void {
  validWebhookTotal.inc();
}
