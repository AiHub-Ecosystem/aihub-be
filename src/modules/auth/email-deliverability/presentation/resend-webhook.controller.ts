import { Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { invalidRequest } from '@/common/errors/invalid-request';
import { unauthorized } from '@/common/errors/unauthorized';
import { parseRequestBody } from '@/common/http/parsing/parse-request-body';
import { isDateTime } from '@/contracts/date-time-format';
import {
  RESEND_WEBHOOK_RECEIVER,
  type ResendWebhookReceiverPort,
} from '@/modules/auth/email-deliverability/application/resend-webhook-receiver.port';
import { normalizeEmail } from '@/modules/auth/public/local-auth';
import { ResendWebhookEnvelopeSchema } from './resend-webhook.schema';

interface RawWebhookRequest extends FastifyRequest {
  rawBody?: Buffer;
}

@Controller()
export class ResendWebhookController {
  constructor(
    @Inject(RESEND_WEBHOOK_RECEIVER)
    private readonly receiver: ResendWebhookReceiverPort,
  ) {}

  @Post('/internal/webhooks/resend')
  @HttpCode(204)
  async receive(@Req() request: RawWebhookRequest): Promise<void> {
    const svixId = header(request, 'svix-id');
    if (request.rawBody === undefined || svixId === undefined) {
      throw unauthorized('Invalid webhook signature');
    }
    if (svixId.length > 256) {
      throw invalidRequest();
    }
    const payload = parseRequestBody(ResendWebhookEnvelopeSchema, request.body);
    const data = payload.data;
    const eventType = payload.type;
    const occurredAt = parseDate(payload.created_at);
    const recipient = normalizeRecipient(readRecipient(data));
    if (
      ['email.bounced', 'email.complained', 'email.delivered'].includes(
        eventType,
      ) &&
      (occurredAt === undefined || recipient === undefined)
    ) {
      throw invalidRequest();
    }

    await this.receiver.receive({
      svixId,
      eventType,
      receivedAt: new Date(),
      ...(data?.email_id === undefined ? {} : { emailId: data.email_id }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
      ...(recipient === undefined ? {} : { recipient }),
      ...(data?.bounce?.type === undefined
        ? {}
        : { bounceType: data.bounce.type }),
    });
  }
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' ? value : undefined;
}

function parseDate(value: unknown): Date | undefined {
  return typeof value === 'string' && isDateTime(value)
    ? new Date(value)
    : undefined;
}

function readRecipient(
  data: Record<string, unknown> | undefined,
): string | undefined {
  const recipients = data?.['to'];
  return Array.isArray(recipients) &&
    recipients.length === 1 &&
    typeof recipients[0] === 'string'
    ? recipients[0]
    : undefined;
}

function normalizeRecipient(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return normalizeEmail(value);
  } catch {
    return undefined;
  }
}
