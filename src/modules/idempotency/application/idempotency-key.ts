import { AppError } from '@/common/errors/app-error';
import {
  type IdempotencyOperation,
  idempotencyMode,
} from './idempotency-operation';

function invalidIdempotencyKey(): AppError {
  return new AppError({
    code: 'INVALID_REQUEST',
    message: 'Idempotency-Key must be between 1 and 255 UTF-8 bytes',
    retryable: false,
  });
}

function isOptionalIdempotency(
  mode: ReturnType<typeof idempotencyMode>,
): boolean {
  return mode === 'optional';
}

export function normalizeIdempotencyKey(
  header: string | readonly string[] | undefined,
): string | undefined {
  if (typeof header !== 'string') return undefined;
  const normalized = header.trim();
  const bytes = Buffer.byteLength(normalized, 'utf8');
  return bytes >= 1 && bytes <= 255 ? normalized : undefined;
}

export function requireIdempotencyKey(
  header: string | readonly string[] | undefined,
): string {
  const normalized = normalizeIdempotencyKey(header);
  if (normalized === undefined) throw invalidIdempotencyKey();
  return normalized;
}

export function resolveIdempotencyKey(
  operation: IdempotencyOperation,
  header: string | readonly string[] | undefined,
): string | undefined {
  const mode = idempotencyMode(operation);
  if (
    mode === 'none' ||
    (isOptionalIdempotency(mode) && header === undefined)
  ) {
    return undefined;
  }
  return requireIdempotencyKey(header);
}
