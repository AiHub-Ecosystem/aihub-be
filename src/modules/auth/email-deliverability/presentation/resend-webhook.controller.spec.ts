import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { getMetrics } from '@/common/observability/metrics/metrics';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import {
  RESEND_WEBHOOK_RECEIVER,
  type ResendWebhookEventInput,
} from '@/modules/auth/email-deliverability/application/resend-webhook-receiver.port';
import { registerResendWebhookRawBodyHook } from '@/modules/auth/public/resend-webhook';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { RUNTIME_SECRET_PROVIDER } from '@/modules/secrets/application/runtime-secret-provider.port';
import { ResendWebhookController } from './resend-webhook.controller';

describe('Resend webhook HTTP boundary', () => {
  const secret = 'whsec_' + Buffer.from('webhook-secret').toString('base64');
  const receive = jest.fn<Promise<void>, [ResendWebhookEventInput]>();
  let webhookSecret: string | undefined;
  let app: NestFastifyApplication;

  beforeEach(async () => {
    webhookSecret = secret;
    receive.mockReset().mockResolvedValue(undefined);
    const moduleRef = await Test.createTestingModule({
      controllers: [ResendWebhookController],
      providers: [
        { provide: RESEND_WEBHOOK_RECEIVER, useValue: { receive } },
        {
          provide: RUNTIME_SECRET_PROVIDER,
          useValue: {
            getSnapshot: () => ({
              resend: { apiKey: 'api-key', webhookSecret },
            }),
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 1024 * 1024 }),
      { logger: false },
    );
    app.useGlobalFilters(
      new HttpExceptionFilter({
        finalize: async () => undefined,
        recordUndeliveredResponse: async () => undefined,
      }),
    );
    registerResendWebhookRawBodyHook(
      app.getHttpAdapter().getInstance(),
      () => webhookSecret,
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  function headers(body: string) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac('sha256', Buffer.from('webhook-secret'))
      .update(Buffer.from('msg_123.' + timestamp + '.' + body))
      .digest('base64');
    return {
      'content-type': 'application/json',
      'svix-id': 'msg_123',
      'svix-timestamp': timestamp,
      'svix-signature': 'v1,' + signature,
    };
  }

  it('passes exact signed bytes through the real Fastify route', async () => {
    const payload = '{ "type": "future.event", "data": {} }';
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: headers(payload),
    });
    expect(response.statusCode).toBe(204);
    expect(receive.mock.calls[0]?.[0]).toMatchObject({
      svixId: 'msg_123',
      eventType: 'future.event',
    });
  });

  it('rejects invalid signatures before parsing malformed JSON', async () => {
    const payload = '{malformed';
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: { ...headers(payload), 'svix-signature': 'v1,invalid' },
    });
    expect(response.statusCode).toBe(401);
    expect(receive).not.toHaveBeenCalled();
  });

  it('boots without a secret and returns 503 without parsing or writing', async () => {
    webhookSecret = undefined;
    const payload = '{malformed';
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: headers(payload),
    });
    expect(response.statusCode).toBe(503);
    expect(receive).not.toHaveBeenCalled();
  });

  it('returns 400 for signed malformed JSON', async () => {
    const payload = '{malformed';
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: headers(payload),
    });
    expect(response.statusCode).toBe(400);
    expect(receive).not.toHaveBeenCalled();
  });

  it('requires a signature even when the body is empty', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload: '',
      headers: { 'content-type': 'application/json' },
    });
    expect(response.statusCode).toBe(401);
    expect(receive).not.toHaveBeenCalled();
  });

  it.each(['', ' ', '1e9', '1796351932.0', '+1796351932'])(
    'rejects non-decimal timestamp %j',
    async (timestamp) => {
      const payload = '{ "type": "future.event" }';
      const signed = headers(payload);
      signed['svix-timestamp'] = timestamp;
      signed['svix-signature'] =
        'v1,' +
        createHmac('sha256', Buffer.from('webhook-secret'))
          .update(Buffer.from('msg_123.' + timestamp + '.' + payload))
          .digest('base64');
      const response = await app.inject({
        method: 'POST',
        url: '/internal/webhooks/resend',
        payload,
        headers: signed,
      });
      expect(response.statusCode).toBe(401);
      expect(receive).not.toHaveBeenCalled();
    },
  );

  it.each([
    { type: '' },
    { type: 'x'.repeat(129) },
    { type: 'future.event', data: { email_id: 'x'.repeat(257) } },
    { type: 'future.event', data: { bounce: { type: 'x'.repeat(129) } } },
  ])('bounds retained event metadata %j', async (body) => {
    const payload = JSON.stringify(body);
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: headers(payload),
    });
    expect(response.statusCode).toBe(400);
    expect(receive).not.toHaveBeenCalled();
  });

  it.each(['bounced', 'complained', 'delivered'])(
    'verifies and maps the authentic signed %s capture',
    async (kind) => {
      const capture = JSON.parse(
        readFileSync(
          join(
            process.cwd(),
            'test/fixtures/resend/email-' + kind + '.capture.json',
          ),
          'utf8',
        ),
      ) as {
        retired_signing_secret: string;
        raw_body_base64: string;
        headers: Record<string, string>;
      };
      const raw = Buffer.from(capture.raw_body_base64, 'base64');
      const payload = JSON.parse(raw.toString('utf8')) as {
        type: string;
        created_at: string;
        data: { email_id: string; to: string[] };
      };
      webhookSecret = capture.retired_signing_secret;
      jest
        .spyOn(Date, 'now')
        .mockReturnValue(Number(capture.headers['svix-timestamp']) * 1000);
      const response = await app.inject({
        method: 'POST',
        url: '/internal/webhooks/resend',
        payload: raw,
        headers: { 'content-type': 'application/json', ...capture.headers },
      });
      expect(response.statusCode).toBe(204);
      expect(receive.mock.calls[0]?.[0]).toMatchObject({
        eventType: payload.type,
        emailId: payload.data.email_id,
        occurredAt: new Date(payload.created_at),
        recipient: payload.data.to[0],
      });
      const changed = Buffer.from(raw);
      changed[0] = 32;
      const mutated = await app.inject({
        method: 'POST',
        url: '/internal/webhooks/resend',
        payload: changed,
        headers: { 'content-type': 'application/json', ...capture.headers },
      });
      expect(mutated.statusCode).toBe(401);
      expect(receive).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['svix-id', 'svix-timestamp', 'svix-signature'])(
    'requires the %s header',
    async (name) => {
      const payload = '{ "type": "future.event" }';
      const signed: Record<string, string> = headers(payload);
      delete signed[name];
      const response = await app.inject({
        method: 'POST',
        url: '/internal/webhooks/resend',
        payload,
        headers: signed,
      });
      expect(response.statusCode).toBe(401);
      expect(receive).not.toHaveBeenCalled();
    },
  );

  it.each([-301, -300, 300, 301])(
    'checks the signed timestamp at offset %s seconds',
    async (offset) => {
      const payload = '{ "type": "future.event" }';
      const signed = headers(payload);
      jest
        .spyOn(Date, 'now')
        .mockReturnValue((Number(signed['svix-timestamp']) + offset) * 1000);
      const response = await app.inject({
        method: 'POST',
        url: '/internal/webhooks/resend',
        payload,
        headers: signed,
      });
      expect(response.statusCode).toBe(Math.abs(offset) <= 300 ? 204 : 401);
    },
  );

  it('accepts one matching v1 candidate and rejects a changed signed body', async () => {
    const payload = '{ "type": "future.event" }';
    const signed = headers(payload);
    signed['svix-signature'] =
      'v2,ignored v1,invalid ' + signed['svix-signature'];
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: signed,
    });
    expect(response.statusCode).toBe(204);
    const changed = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload: payload + ' ',
      headers: signed,
    });
    expect(changed.statusCode).toBe(401);
  });

  it.each([
    { to: undefined },
    { to: [] },
    { to: ['one@example.com', 'two@example.com'] },
    { to: ['invalid'] },
    { to: [42] },
  ])('rejects a malformed known-event recipient %j', async ({ to }) => {
    const payload = JSON.stringify({
      type: 'email.complained',
      created_at: new Date().toISOString(),
      data: { to },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: headers(payload),
    });
    expect(response.statusCode).toBe(400);
    expect(receive).not.toHaveBeenCalled();
  });

  it('normalizes the verified address with the canonical email policy', async () => {
    const payload = JSON.stringify({
      type: 'email.complained',
      created_at: new Date().toISOString(),
      data: { to: [' User@Example.COM '] },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: headers(payload),
    });
    expect(response.statusCode).toBe(204);
    expect(receive.mock.calls[0]?.[0]?.recipient).toBe('user@example.com');
  });

  it.each([undefined, '2026-02-30T00:00:00Z', 'invalid', '2026-12-04'])(
    'rejects an invalid provider timestamp %s',
    async (createdAt) => {
      const payload = JSON.stringify({
        type: 'email.delivered',
        created_at: createdAt,
        data: { to: ['test@example.com'] },
      });
      const response = await app.inject({
        method: 'POST',
        url: '/internal/webhooks/resend',
        payload,
        headers: headers(payload),
      });
      expect(response.statusCode).toBe(400);
      expect(receive).not.toHaveBeenCalled();
    },
  );

  it('redacts failures and bounds unknown event metadata in logs and metrics', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const marker = 'sensitive-provider-value';
    receive.mockRejectedValue(databaseUnavailableError(new Error(marker)));
    const payload = JSON.stringify({
      type: marker,
      data: { email_id: marker, to: [marker + '@example.com'] },
    });
    const signed = headers(payload);
    const response = await app.inject({
      method: 'POST',
      url: '/internal/webhooks/resend',
      payload,
      headers: signed,
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain(marker);
    expect(log).toHaveBeenCalledWith({
      outcome: 'unavailable',
      event_type: 'unknown',
      failure_class: 'unavailable',
      http_status: '503',
    });
    const observed = JSON.stringify(log.mock.calls) + (await getMetrics());
    expect(observed).not.toContain(marker);
    expect(observed).not.toContain(signed['svix-signature']);
    expect(observed).not.toContain(signed['svix-id']);
    expect(observed).toContain('aihub_resend_webhook_total');
  });

  it.each([false, true])(
    'enforces the global body limit with chunked=%s',
    async (chunked) => {
      const payload = 'x'.repeat(1024 * 1024 + 1);
      const response = await app.inject({
        method: 'POST',
        url: '/internal/webhooks/resend',
        payload: chunked
          ? Readable.from([payload.slice(0, 100), payload.slice(100)])
          : payload,
        headers: {
          ...headers(payload),
          ...(chunked ? { 'transfer-encoding': 'chunked' } : {}),
        },
      });
      expect(response.statusCode).toBe(413);
      expect(receive).not.toHaveBeenCalled();
    },
  );
});
