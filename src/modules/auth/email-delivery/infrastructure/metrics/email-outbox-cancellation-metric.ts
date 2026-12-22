import { Gauge, type Registry } from '@prometheus-io/client';

import type { EmailDeliveryCancelReason } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';

import { createSingleFlightMetric } from './single-flight-metric';

export type EmailDeliveryKindLabel = string;

export interface EmailOutboxCancellationSample {
  readonly kind: EmailDeliveryKindLabel;
  readonly reason: EmailDeliveryCancelReason;
  readonly timestampSeconds: number;
}

type Source = () => Promise<readonly EmailOutboxCancellationSample[]>;

export function registerEmailOutboxCancellationMetric(
  registry: Registry,
): (source: Source | undefined) => void {
  const metric = createSingleFlightMetric<
    readonly EmailOutboxCancellationSample[]
  >({
    prepare: () => gauge.reset(),
    collectSample: (samples) => {
      for (const sample of samples) {
        gauge.set(
          { kind: sample.kind, reason: sample.reason },
          sample.timestampSeconds,
        );
      }
    },
    reset: () => gauge.reset(),
  });

  const gauge = new Gauge({
    name: 'aihub_email_delivery_cancelled_timestamp_seconds',
    help: 'Unix timestamp of the latest durable cancellation by email kind and reason.',
    labelNames: ['kind', 'reason'],
    registers: [registry],
    collect: metric.collect,
  });

  return metric.setSource;
}
