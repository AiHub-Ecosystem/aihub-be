export interface ResendWebhookEventInput {
  readonly svixId: string;
  readonly emailId?: string;
  readonly eventType: string;
  readonly bounceType?: string;
  readonly occurredAt?: Date;
  readonly recipient?: string;
  readonly receivedAt: Date;
}

export interface ResendWebhookReceiverPort {
  receive(input: ResendWebhookEventInput): Promise<void>;
}

export const RESEND_WEBHOOK_RECEIVER = Symbol('RESEND_WEBHOOK_RECEIVER');

export interface ResendWebhookEventPurger {
  prune(now: Date): Promise<number>;
  pruneClosedRecipients(now: Date): Promise<number>;
}

export const RESEND_WEBHOOK_EVENT_PURGER = Symbol(
  'RESEND_WEBHOOK_EVENT_PURGER',
);
