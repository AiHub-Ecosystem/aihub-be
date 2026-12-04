import { createHmac, timingSafeEqual } from 'node:crypto';

import { AppError } from '@/common/errors/app-error';
import { unauthorized } from '@/common/errors/unauthorized';

const MAX_TIMESTAMP_AGE_SECONDS = 5 * 60;

export function isValidResendWebhookSignature(input: {
  readonly secret: string | undefined;
  readonly svixId: string | undefined;
  readonly svixTimestamp: string | undefined;
  readonly svixSignature: string | undefined;
  readonly rawBody: Buffer;
  readonly now?: Date;
}): boolean {
  if (
    input.secret === undefined ||
    !input.secret.startsWith('whsec_') ||
    input.svixId === undefined ||
    input.svixId.length === 0 ||
    input.svixTimestamp === undefined ||
    input.svixSignature === undefined
  ) {
    return false;
  }
  if (!/^(?:0|[1-9]\d*)$/.test(input.svixTimestamp)) return false;
  const timestamp = Number(input.svixTimestamp);
  if (!Number.isSafeInteger(timestamp)) return false;
  const nowSeconds = Math.floor((input.now?.getTime() ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - timestamp) > MAX_TIMESTAMP_AGE_SECONDS) {
    return false;
  }

  const key = decodeBase64(input.secret.slice('whsec_'.length));
  if (key === undefined) {
    return false;
  }
  if (key.length === 0) return false;
  const signed = Buffer.concat([
    Buffer.from(`${input.svixId}.${input.svixTimestamp}.`, 'utf8'),
    input.rawBody,
  ]);
  const expected = createHmac('sha256', key).update(signed).digest();
  return input.svixSignature.split(' ').some((candidate) => {
    const [version, encoded] = candidate.split(',', 2);
    if (version !== 'v1' || encoded === undefined) return false;
    const actual = decodeBase64(encoded);
    if (actual === undefined) return false;
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  });
}

export function verifyResendWebhookSignature(
  input: Parameters<typeof isValidResendWebhookSignature>[0],
): void {
  if (input.secret === undefined) {
    throw new AppError({
      code: 'SERVICE_OVERLOADED',
      message: 'Resend webhook receiver is temporarily unavailable',
      retryable: true,
    });
  }
  if (!isValidResendWebhookSignature(input)) {
    throw unauthorized('Invalid webhook signature');
  }
}

function decodeBase64(value: string): Buffer | undefined {
  if (value.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return undefined;
  }
  const decoded = Buffer.from(value, 'base64');
  return decoded.toString('base64') === value ? decoded : undefined;
}
