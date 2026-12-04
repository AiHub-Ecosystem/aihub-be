import { Readable } from 'node:stream';

import { payloadTooLarge } from '@/common/errors/upload-errors';
import { isRecord } from '@/common/is-record';
import { verifyResendWebhookSignature } from '@/modules/auth/email-deliverability/application/resend-webhook-signature';
import { reportResendWebhook } from './resend-webhook-observability';

const RESEND_WEBHOOK_PATH = '/internal/webhooks/resend';

interface HookRequest {
  rawBody?: Buffer;
  readonly body?: unknown;
  readonly headers: Readonly<
    Record<string, string | readonly string[] | undefined>
  >;
  readonly routeOptions: { readonly bodyLimit: number };
}

interface RouteOptions {
  url?: string;
  method?: string | readonly string[];
  preParsing?: unknown;
  onResponse?: unknown;
}

interface HookableInstance {
  addHook(name: 'onRoute', hook: (route: RouteOptions) => void): void;
}

function isPayloadStream(
  value: unknown,
): value is AsyncIterable<Uint8Array | string> {
  return (
    isRecord(value) &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === 'function'
  );
}

export function registerResendWebhookRawBodyHook(
  instance: HookableInstance,
  resolveSecret: () => string | undefined,
): void {
  instance.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (route.url !== RESEND_WEBHOOK_PATH || !methods.includes('POST')) return;

    route.onResponse = (
      request: HookRequest,
      reply: { readonly statusCode: number },
      done: () => void,
    ): void => {
      try {
        reportResendWebhook(
          isRecord(request.body) ? request.body['type'] : undefined,
          reply.statusCode,
        );
      } catch {
        // Observability must preserve an already committed acknowledgement.
      }
      done();
    };

    route.preParsing = async (
      request: HookRequest,
      _reply: unknown,
      payload: unknown,
    ): Promise<unknown> => {
      if (!isPayloadStream(payload)) return payload;
      const limit = request.routeOptions.bodyLimit;
      if (Number(request.headers['content-length']) > limit) {
        throw payloadTooLarge('PAYLOAD_TOO_LARGE', 'Request body is too large');
      }
      const chunks: Buffer[] = [];
      let receivedEncodedLength = 0;
      for await (const chunk of payload) {
        const bytes = Buffer.from(chunk);
        receivedEncodedLength += bytes.length;
        if (receivedEncodedLength > limit) {
          throw payloadTooLarge(
            'PAYLOAD_TOO_LARGE',
            'Request body is too large',
          );
        }
        chunks.push(bytes);
      }
      const rawBody = Buffer.concat(chunks);
      verifyResendWebhookSignature({
        secret: resolveSecret(),
        svixId: stringHeader(request, 'svix-id'),
        svixTimestamp: stringHeader(request, 'svix-timestamp'),
        svixSignature: stringHeader(request, 'svix-signature'),
        rawBody,
      });
      request.rawBody = rawBody;
      // Delay Fastify parsing until verification, including empty or malformed JSON.
      return Object.assign(Readable.from([rawBody]), { receivedEncodedLength });
    };
  });
}

function stringHeader(request: HookRequest, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' ? value : undefined;
}
