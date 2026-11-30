import type { ErrorCode } from './error-code';

/**
 * A downstream answer that counts against the AI Service's health: every 5xx,
 * and a 401 or 403 because it means AIHUB's own credential was rejected, not
 * that the customer sent something wrong. A circuit breaker counts these, and
 * an idempotency record they leave is kept as failed, not deleted (#845).
 * Other 4xx answers blame the request; 408 and 425 are retryable but say
 * nothing about the service.
 */
export function isDownstreamFault(status: number, code?: ErrorCode): boolean {
  return status >= 500 || isDownstreamCredentialRejection(status, code);
}

/** The AI Service rejected the internal credential AIHUB presented. */
export function isDownstreamCredentialRejection(
  status: number,
  code?: ErrorCode,
): boolean {
  // An adapter can identify a resource ownership refusal in a provider's 403.
  return status === 401 || (status === 403 && code !== 'NOT_FOUND');
}
