import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type EmailMessage,
  EmailProviderTransportError,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { ResendEmailSender } from './resend-email.sender';

describe('ResendEmailSender', () => {
  const message: EmailMessage = {
    recipient: 'person@example.com',
    subject: 'Subject from Auth',
    text: 'Plain text from Auth',
    html: '<p>HTML from Auth</p>',
  };

  it('maps a finished message to a bounded Resend request', async () => {
    const calls: Array<{ input: string; init: RequestInit | undefined }> = [];
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'AIHUB <no-reply@example.com>',
      async (input, init) => {
        calls.push({ input, init });
        return { status: 200, headers: { get: () => null } };
      },
    );

    await sender.send(message, { idempotencyKey: 'edr_one' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe('https://api.resend.com/emails');
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      headers: {
        authorization: 'Bearer resend-secret',
        'content-type': 'application/json',
        'Idempotency-Key': 'edr_one',
      },
    });
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    const requestBody = calls[0]?.init?.body;
    if (typeof requestBody !== 'string') {
      throw new Error('Expected a serialized Resend request body');
    }
    expect(JSON.parse(requestBody)).toEqual({
      from: 'AIHUB <no-reply@example.com>',
      to: ['person@example.com'],
      subject: 'Subject from Auth',
      text: 'Plain text from Auth',
      html: '<p>HTML from Auth</p>',
    });
  });

  it('omits HTML when the finished message has none', async () => {
    let body = '';
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async (_input, init) => {
        if (typeof init?.body !== 'string') {
          throw new Error('Expected a serialized Resend request body');
        }
        body = init.body;
        return { status: 200, headers: { get: () => null } };
      },
    );

    await sender.send({
      recipient: 'person@example.com',
      subject: 'Subject',
      text: 'Plain text',
    });

    expect(JSON.parse(body)).toEqual({
      from: 'no-reply@example.com',
      to: ['person@example.com'],
      subject: 'Subject',
      text: 'Plain text',
    });
  });

  it('extracts the provider message ID from the captured Sandbox response', async () => {
    const fixture = JSON.parse(
      readFileSync(
        join(process.cwd(), 'test/fixtures/resend/email-success.200.json'),
        'utf8',
      ),
    ) as unknown;
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () =>
        new Response(JSON.stringify(fixture), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 200,
      retryAfter: undefined,
      providerMessageId: '01a23c43-e71e-72c9-b28c-21631e08a6b1',
    });
  });

  it.each([
    ['a response without an id', JSON.stringify({}), 'missing'],
    ['a non-string id', JSON.stringify({ id: 42 }), 'malformed'],
    ['an invalid JSON body', 'not json', 'malformed'],
    ['an empty id', JSON.stringify({ id: '' }), 'malformed'],
    ['a whitespace id', JSON.stringify({ id: '  ' }), 'malformed'],
    ['a null id', JSON.stringify({ id: null }), 'malformed'],
    [
      'an ID containing a NUL',
      JSON.stringify({ id: 'provider\u0000id' }),
      'malformed',
    ],
    [
      'an ID containing an unpaired surrogate',
      '{"id":"provider\\ud800id"}',
      'malformed',
    ],
    ['an oversized id', JSON.stringify({ id: 'a'.repeat(256) }), 'malformed'],
    [
      'an oversized UTF-8 id',
      JSON.stringify({ id: 'é'.repeat(128) }),
      'malformed',
    ],
    [
      'an oversized body',
      JSON.stringify({ id: 'ok', pad: 'a'.repeat(4096) }),
      'malformed',
    ],
  ] as const)(
    'accepts a 2xx with %s without retaining an ID',
    async (_case, body, reason) => {
      const sender = new ResendEmailSender(
        { apiKey: 'resend-secret' },
        'no-reply@example.com',
        async () => ({
          status: 202,
          headers: { get: () => null },
          text: async () => body,
        }),
      );

      await expect(sender.send(message)).resolves.toEqual({
        status: 202,
        retryAfter: undefined,
        providerMessageIdParseError: reason,
      });
    },
  );

  it('returns safe metadata for provider rejection without exposing its body', async () => {
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => ({
        status: 422,
        headers: { get: () => null },
        text: async () => 'provider-private-response',
      }),
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 422,
      retryAfter: undefined,
    });
  });

  it('returns only the provider status and Retry-After header', async () => {
    const response = {
      ok: false,
      status: 429,
      headers: {
        get: (name: string) => (name === 'retry-after' ? '30' : null),
      },
      text: async () => 'provider-private-response',
    };
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => response,
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 429,
      retryAfter: '30',
    });
  });

  it('classifies a fetch rejection without retaining the thrown error', async () => {
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => {
        throw new Error('private transport details');
      },
    );

    const rejection = sender.send(message);
    await expect(rejection).rejects.toMatchObject({
      name: 'EmailProviderTransportError',
      message: 'Email provider transport failed',
    });
    await expect(rejection).rejects.toBeInstanceOf(EmailProviderTransportError);
  });

  it('does not classify sender serialization errors as provider transport failures', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const fetcher = jest.fn(async () => ({
      status: 200,
      headers: { get: () => null },
    }));
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      fetcher,
    );

    await expect(
      sender.send({ ...message, subject: circular as unknown as string }),
    ).rejects.not.toBeInstanceOf(EmailProviderTransportError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('cancels the body of every non-409 non-2xx response so its connection is released', async () => {
    for (const status of [422, 429, 500]) {
      const cancel = jest.fn(async () => undefined);
      const text = jest.fn(async () => '{}');
      const sender = new ResendEmailSender(
        { apiKey: 'resend-secret' },
        'no-reply@example.com',
        async () => ({
          status,
          headers: { get: () => null },
          body: { cancel },
          text,
        }),
      );

      await sender.send(message, { idempotencyKey: 'edr_one' });

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(text).not.toHaveBeenCalled();
    }
  });

  it('reads the bounded body of a 2xx response before returning its ID metadata', async () => {
    const text = jest.fn(async () => JSON.stringify({ id: 'provider-id' }));
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => ({
        status: 200,
        headers: { get: () => null },
        text,
      }),
    );

    await expect(sender.send(message)).resolves.toMatchObject({
      providerMessageId: 'provider-id',
    });
    expect(text).toHaveBeenCalledTimes(1);
  });
});
