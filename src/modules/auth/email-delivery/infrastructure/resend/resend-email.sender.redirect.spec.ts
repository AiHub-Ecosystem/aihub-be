import { type Server, createServer } from 'node:http';

import {
  type EmailMessage,
  EmailProviderTransportError,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import { ResendEmailSender } from './resend-email.sender';

const message: EmailMessage = {
  recipient: 'person@example.com',
  subject: 'Subject from Auth',
  text: 'Plain text from Auth',
  html: '<p>HTML from Auth</p>',
};

interface CapturedRequest {
  readonly method: string;
  readonly idempotencyKey: string | undefined;
  readonly body: string;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected a loopback TCP address');
  }
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
}

describe('ResendEmailSender redirect boundary', () => {
  it.each([301, 302, 303, 307, 308])(
    'refuses a %i redirect before the second origin sees the payload or key',
    async (status) => {
      const targetRequests: CapturedRequest[] = [];
      const target = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
          body += chunk;
        });
        request.on('end', () => {
          targetRequests.push({
            method: request.method ?? '',
            idempotencyKey: request.headers['idempotency-key'] as
              | string
              | undefined,
            body,
          });
          response.writeHead(200).end('{"id":"redirect-target"}');
        });
      });
      const targetUrl = await listen(target);
      let firstRequests = 0;
      const first = createServer((_request, response) => {
        firstRequests += 1;
        response.writeHead(status, { location: targetUrl }).end();
      });
      const firstUrl = await listen(first);
      const sender = new ResendEmailSender(
        { apiKey: 'resend-secret' },
        'no-reply@example.com',
        (_input, init) => fetch(firstUrl, init),
      );

      try {
        await expect(
          sender.send(message, { idempotencyKey: 'edr_redirect' }),
        ).rejects.toBeInstanceOf(EmailProviderTransportError);
        expect(firstRequests).toBe(1);
        expect(targetRequests).toEqual([]);
      } finally {
        await close(first);
        await close(target);
      }
    },
  );

  it('classifies a directly returned 3xx as non-success without a second request', async () => {
    let calls = 0;
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => {
        calls += 1;
        return { status: 302, headers: { get: () => '60' } };
      },
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 302,
      retryAfter: '60',
    });
    expect(calls).toBe(1);
  });

  it('still parses the provider message ID from a direct 2xx response', async () => {
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => ({
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ id: 'provider-message-id' }),
      }),
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 200,
      retryAfter: undefined,
      providerMessageId: 'provider-message-id',
    });
  });

  it('still returns a retryable non-success outcome for a direct 5xx response', async () => {
    let calls = 0;
    const sender = new ResendEmailSender(
      { apiKey: 'resend-secret' },
      'no-reply@example.com',
      async () => {
        calls += 1;
        return { status: 503, headers: { get: () => '60' } };
      },
    );

    await expect(sender.send(message)).resolves.toEqual({
      status: 503,
      retryAfter: '60',
    });
    expect(calls).toBe(1);
  });
});
