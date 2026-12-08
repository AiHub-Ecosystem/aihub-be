import { Prisma, type PrismaClient } from '@prisma-client/client';

/**
 * Prototype only (#2351): durable evidence that one identified attempt
 * reservation ought to be refunded. It is applied once, by exact reservation
 * identity, and cleared in the same statement that refunds the attempt.
 */
export interface RefundIntent {
  readonly id: string;
  readonly owner: string;
  readonly attemptedAt: string;
  readonly previousAttempts: number;
  readonly previousAttemptAt: string | null;
  readonly retryAt: string;
}

function intentJson(intent: RefundIntent): Prisma.InputJsonObject {
  return {
    id: intent.id,
    owner: intent.owner,
    attemptedAt: intent.attemptedAt,
    previousAttempts: intent.previousAttempts,
    previousAttemptAt: intent.previousAttemptAt,
    retryAt: intent.retryAt,
  };
}

export async function recordRefundIntent(
  client: Pick<PrismaClient, 'emailDeliveryRequest'>,
  intent: RefundIntent,
): Promise<void> {
  await client.emailDeliveryRequest.updateMany({
    where: {
      id: intent.id,
      status: 'queued',
      leaseOwner: intent.owner,
      attempts: intent.previousAttempts + 1,
      lastAttemptAt: new Date(intent.attemptedAt),
    },
    data: { refundIntent: intentJson(intent) },
  });
}

export async function applyRefundIntent(
  client: Pick<PrismaClient, 'emailDeliveryRequest'>,
  intent: RefundIntent,
): Promise<boolean> {
  const attemptedAt = new Date(intent.attemptedAt);
  const previousAttemptAt =
    intent.previousAttemptAt === null
      ? null
      : new Date(intent.previousAttemptAt);
  const retryAt = new Date(intent.retryAt);
  const applied = await client.emailDeliveryRequest.updateMany({
    where: {
      id: intent.id,
      status: 'queued',
      leaseOwner: intent.owner,
      attempts: intent.previousAttempts + 1,
      lastAttemptAt: attemptedAt,
      refundIntent: { equals: intentJson(intent) },
    },
    data: {
      attempts: intent.previousAttempts,
      lastAttemptAt: previousAttemptAt,
      leaseOwner: null,
      leaseExpiresAt: retryAt,
      refundIntent: Prisma.DbNull,
    },
  });
  return applied.count > 0;
}
