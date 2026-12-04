import { createHmac } from 'node:crypto';

import { isValidResendWebhookSignature } from './resend-webhook-signature';

describe('Resend webhook signature', () => {
  const secret = `whsec_${Buffer.from('test-secret').toString('base64')}`;
  const rawBody = Buffer.from('{"type":"email.delivered"}', 'utf8');
  const timestamp = '1796385600';
  const id = 'msg_123';

  function signature(body = rawBody): string {
    return createHmac('sha256', Buffer.from('test-secret'))
      .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), body]))
      .digest('base64');
  }

  it('verifies the exact raw bytes and accepts one matching v1 signature', () => {
    expect(
      isValidResendWebhookSignature({
        secret,
        svixId: id,
        svixTimestamp: timestamp,
        svixSignature: `v1,invalid v1,${signature()}`,
        rawBody,
        now: new Date(Number(timestamp) * 1000),
      }),
    ).toBe(true);
    expect(
      isValidResendWebhookSignature({
        secret,
        svixId: id,
        svixTimestamp: timestamp,
        svixSignature: `v1,${signature(Buffer.from('{"type":"email.delivered"}'))}`,
        rawBody: Buffer.from('{ "type":"email.delivered" }'),
        now: new Date(Number(timestamp) * 1000),
      }),
    ).toBe(false);
  });

  it.each([300, 301, -301])(
    'rejects timestamps outside the five-minute window (%s)',
    (offset) => {
      expect(
        isValidResendWebhookSignature({
          secret,
          svixId: id,
          svixTimestamp: timestamp,
          svixSignature: `v1,${signature()}`,
          rawBody,
          now: new Date((Number(timestamp) + offset) * 1000),
        }),
      ).toBe(offset === 300);
    },
  );
});
