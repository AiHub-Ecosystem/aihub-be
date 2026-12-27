import { createHash, createHmac, randomBytes } from 'node:crypto';
import { internalError } from '@/common/errors/app-error';

import { constantTimeEquals } from '@/common/security/constant-time-equals';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_MS = 30_000;
const TOTP_DIGITS = 6;
const RECOVERY_CODE_COUNT = 8;

export const TOTP_CODE_PATTERN = /^\d{6}$/u;

export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

export function verifyTotp(secret: string, code: string, now: Date): boolean {
  return matchingTotpStep(secret, code, now) !== undefined;
}

export function matchingTotpStep(
  secret: string,
  code: string,
  now: Date,
): number | undefined {
  if (!TOTP_CODE_PATTERN.test(code)) return undefined;
  const key = decodeBase32(secret);
  const counter = Math.floor(now.getTime() / TOTP_STEP_MS);
  let matchedStep: number | undefined;
  let matches = 0;
  for (const offset of [-1, 0, 1]) {
    const step = counter + offset;
    if (step >= 0 && constantTimeEquals(totpAt(key, step), code)) {
      matchedStep = step;
      matches += 1;
    }
  }
  return matches === 1 ? matchedStep : undefined;
}

/** Whether a step matched earlier is still inside the accepted window at `now`. */
export function isTotpStepAccepted(step: number, now: Date): boolean {
  return Math.abs(Math.floor(now.getTime() / TOTP_STEP_MS) - step) <= 1;
}

export function generateMfaRecoveryCodes(): readonly string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const encoded = encodeBase32(randomBytes(10));
    return encoded.match(/.{4}/gu)?.join('-') ?? encoded;
  });
}

export function hashMfaRecoveryCode(code: string): string {
  const normalized = code.replaceAll('-', '').trim().toUpperCase();
  return createHash('sha256').update(normalized).digest('hex');
}

export function recoveryCodesVersion(
  factorId: string,
  revision: bigint,
): string {
  return createHash('sha256').update(`${factorId}:${revision}`).digest('hex');
}

function totpAt(secret: Buffer, counter: number): string {
  const movingFactor = Buffer.alloc(8);
  movingFactor.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(movingFactor).digest();
  const lastByte = digest[digest.length - 1];
  if (lastByte === undefined) throw internalError('TOTP digest is empty');
  const offset = lastByte & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

function encodeBase32(value: Uint8Array): string {
  let bits = 0;
  let buffer = 0;
  let encoded = '';
  for (const byte of value) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      encoded += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  // Both callers pass exact multiples of 5 bytes (10 and 20), leaving bits === 0.
  return encoded;
}

function decodeBase32(value: string): Buffer {
  if (!/^[A-Z2-7]+$/u.test(value))
    throw internalError('TOTP secret is invalid');
  let bits = 0;
  let buffer = 0;
  const decoded: number[] = [];
  for (const character of value) {
    buffer = (buffer << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      decoded.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(decoded);
}
