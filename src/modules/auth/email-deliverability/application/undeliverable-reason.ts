import type { ResendWebhookEventInput } from './resend-webhook-receiver.port';

export function undeliverableReason(
  input: ResendWebhookEventInput,
): 'hard_bounce' | 'complaint' | undefined {
  if (input.eventType === 'email.complained') return 'complaint';
  if (
    input.eventType === 'email.bounced' &&
    input.bounceType?.toLowerCase() === 'permanent'
  ) {
    return 'hard_bounce';
  }
  return undefined;
}
