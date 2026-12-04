import { Logger } from '@nestjs/common';
import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';

const EVENT_TYPES = new Set([
  'email.bounced',
  'email.complained',
  'email.delivered',
  'email.delivery_delayed',
  'email.failed',
]);
const outcomes = new Counter({
  name: 'aihub_resend_webhook_total',
  help: 'Resend webhook responses by bounded event type and outcome.',
  labelNames: ['event_type', 'outcome', 'failure_class', 'http_status'],
  registers: [registry],
});
const logger = new Logger('ResendWebhook');

export function reportResendWebhook(eventType: unknown, status: number): void {
  const httpStatus = [204, 400, 401, 413, 415, 503].includes(status)
    ? status
    : 500;
  const outcome =
    httpStatus === 204
      ? 'accepted'
      : httpStatus < 500
        ? 'rejected'
        : 'unavailable';
  const failureClass =
    httpStatus === 204
      ? 'none'
      : httpStatus === 401
        ? 'signature'
        : httpStatus < 500
          ? 'payload'
          : 'unavailable';
  const sample = {
    event_type:
      typeof eventType === 'string' && EVENT_TYPES.has(eventType)
        ? eventType
        : 'unknown',
    outcome,
    failure_class: failureClass,
    http_status: String(httpStatus),
  };
  try {
    outcomes.inc(sample);
  } catch {
    /* Observability cannot change the provider acknowledgement. */
  }
  logger.log(sample);
}
