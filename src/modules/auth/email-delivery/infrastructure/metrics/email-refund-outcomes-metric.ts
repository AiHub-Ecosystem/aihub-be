import type { EmailRefundOutcomeState } from '@/modules/auth/email-delivery/application/ports/email-delivery-request.types';
import { Counter, Gauge, type Registry } from '@prometheus-io/client';
import type { EmailDeliveryKindLabel } from './email-outbox-cancellation-metric';

export const EMAIL_REFUND_OUTCOME_STATES = [
  'classified',
  'committed',
  'unresolved',
  'refused',
] as const;

export interface EmailRefundUnresolvedAgeSample {
  readonly kind: EmailDeliveryKindLabel;
  readonly oldestAgeSeconds: number;
}

export function registerEmailRefundOutcomeMetrics(registry: Registry): {
  setKinds(kinds: readonly EmailDeliveryKindLabel[]): void;
  setSource(
    source:
      | (() => Promise<readonly EmailRefundUnresolvedAgeSample[]>)
      | undefined,
  ): void;
  record(kind: EmailDeliveryKindLabel, state: EmailRefundOutcomeState): void;
} {
  let kinds: readonly EmailDeliveryKindLabel[] = [];
  let source:
    | (() => Promise<readonly EmailRefundUnresolvedAgeSample[]>)
    | undefined;
  let pending: Promise<void> | undefined;
  const outcomes = new Counter({
    name: 'aihub_email_refund_outcomes_total',
    help: 'Email attempt refunds by kind and durable outcome state.',
    labelNames: ['kind', 'state'],
    registers: [registry],
  });
  const unresolvedAge = new Gauge({
    name: 'aihub_email_refund_unresolved_age_seconds',
    help: 'Age of the oldest unresolved email attempt refund by kind.',
    labelNames: ['kind'],
    registers: [registry],
    collect: read,
  });

  async function read(): Promise<void> {
    if (source === undefined) return Promise.resolve();
    pending ??= (async () => {
      try {
        const samples = await source?.();
        for (const kind of [...kinds, 'unknown']) {
          const sample = samples?.find((entry) => entry.kind === kind);
          unresolvedAge.set({ kind }, sample?.oldestAgeSeconds ?? 0);
        }
      } catch {
        unresolvedAge.reset();
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  }

  return {
    setKinds(nextKinds): void {
      kinds = [...nextKinds];
      for (const kind of [...kinds, 'unknown']) {
        for (const state of EMAIL_REFUND_OUTCOME_STATES) {
          outcomes.inc({ kind, state }, 0);
        }
      }
    },
    setSource(nextSource): void {
      source = nextSource;
      if (nextSource === undefined) unresolvedAge.reset();
    },
    record(kind, state): void {
      outcomes.inc({ kind, state });
    },
  };
}
