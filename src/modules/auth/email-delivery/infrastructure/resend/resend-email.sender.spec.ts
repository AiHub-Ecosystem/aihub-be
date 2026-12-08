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

  it('still answers when cancelling the body fails', async () => {
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => ({
        status: 202,
        headers: { get: () => null },
        body: {
          cancel: async () => {
            throw new Error('already closed');
          },
        },
      }),
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 202,
      retryAfter: undefined,
      providerMessageIdParseError: 'missing',
    });
  });

  it.each([
    ['concurrent_idempotent_requests', 'concurrent'],
    ['invalid_idempotent_request', 'payload_changed'],
  ])(
    'reads the 409 error name %s as the %s idempotency conflict',
    async (name, conflict) => {
      const sender = new ResendEmailSender(
        { apiKey: 'resend-secret' },
        'no-reply@example.com',
        async () => ({
          status: 409,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({ statusCode: 409, name, message: 'private' }),
        }),
      );

      await expect(sender.send(message)).resolves.toEqual({
        status: 409,
        retryAfter: undefined,
        idempotencyConflict: conflict,
      });
    },
  );

  it.each([
    ['an unknown error name', JSON.stringify({ name: 'conflict' })],
    ['an inherited property name', JSON.stringify({ name: 'toString' })],
    ['a body that is not JSON', 'not json'],
    [
      'an oversized body',
      JSON.stringify({
        name: 'invalid_idempotent_request',
        message: 'x'.repeat(5_000),
      }),
    ],
  ])('reports no conflict for a 409 with %s', async (_case, body) => {
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => ({
        status: 409,
        headers: { get: () => null },
        text: async () => body,
      }),
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 409,
      retryAfter: undefined,
    });
  });

  it.each([200, 409])(
    'stops reading a %i body at the limit and cancels the stream',
    async (status) => {
      let cancelled = false;
      const chunk = new TextEncoder().encode('x'.repeat(1_024));
      const total = 16;
      let sent = 0;
      // Finite, so a reader that ignored the limit would drain all sixteen chunks.
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            sent += 1;
            controller.enqueue(chunk);
            if (sent === total) controller.close();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const sender = new ResendEmailSender(
        { apiKey: 'resend-secret' },
        'no-reply@example.com',
        async () => new Response(body, { status }),
      );

      await expect(sender.send(message)).resolves.toEqual({
        status,
        retryAfter: undefined,
        ...(status === 200 ? { providerMessageIdParseError: 'malformed' } : {}),
      });
      expect(cancelled).toBe(true);
      // 4 KiB is four chunks; the fifth crosses the limit and is the last one read.
      expect(sent).toBe(5);
    },
  );

  it.each([' provider-id ', 'a'.repeat(255), 'é'.repeat(127) + 'a'])(
    'preserves a valid provider ID verbatim',
    async (id) => {
      const sender = new ResendEmailSender(
        { apiKey: 'resend-secret' },
        'no-reply@example.com',
        async () => new Response(JSON.stringify({ id }), { status: 200 }),
      );
      await expect(sender.send(message)).resolves.toEqual({
        status: 200,
        retryAfter: undefined,
        providerMessageId: id,
      });
    },
  );

  it('settles acceptance when the success body stream fails', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('private provider detail'));
      },
    });
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => new Response(body, { status: 200 }),
    );
    await expect(sender.send(message)).resolves.toEqual({
      status: 200,
      retryAfter: undefined,
      providerMessageIdParseError: 'malformed',
    });
  });

  it.each([
    [4_096, 'payload_changed'],
    [4_097, undefined],
  ] as const)(
    'classifies a valid 409 document of %i bytes as %s',
    async (bytes, conflict) => {
      const head = JSON.stringify({
        name: 'invalid_idempotent_request',
        pad: '',
      });
      const document = JSON.stringify({
        name: 'invalid_idempotent_request',
        pad: 'x'.repeat(bytes - new TextEncoder().encode(head).byteLength),
      });
      expect(new TextEncoder().encode(document).byteLength).toBe(bytes);
      const sender = new ResendEmailSender(
        { apiKey: 'resend-secret' },
        'no-reply@example.com',
        async () => new Response(document, { status: 409 }),
      );

      await expect(sender.send(message)).resolves.toEqual({
        status: 409,
        retryAfter: undefined,
        ...(conflict === undefined ? {} : { idempotencyConflict: conflict }),
      });
    },
  );

  it('applies the byte limit to a text-only 409 body, not its character count', async () => {
    const document = JSON.stringify({
      name: 'invalid_idempotent_request',
      pad: 'é'.repeat(2_100),
    });
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => ({
        status: 409,
        headers: { get: () => null },
        text: async () => document,
      }),
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 409,
      retryAfter: undefined,
    });
  });

  it('classifies a small streamed 409 body', async () => {
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () =>
        new Response(JSON.stringify({ name: 'invalid_idempotent_request' }), {
          status: 409,
        }),
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 409,
      retryAfter: undefined,
      idempotencyConflict: 'payload_changed',
    });
  });

  it('requires a non-empty sender address', () => {
    expect(
      () =>
        new ResendEmailSender({ apiKey: 'resend-secret' }, '   ', async () => ({
          status: 200,
          headers: { get: () => null },
        })),
    ).toThrow('RESEND_FROM is required');
  });
});
