import type { StepOutcome } from './end-user-erasure.port';

/** What a provider erasure call answered; the CLI client returns this. */
export type ProviderErasureAnswer =
  | { readonly kind: 'completed'; readonly status: number }
  | {
      readonly kind: 'retry';
      readonly status: number;
      readonly retryAfterMs: number;
    }
  | {
      readonly kind: 'action_required';
      readonly errorCode:
        | 'provider_disabled'
        | 'unauthorized'
        | 'not_configured'
        | 'unexpected_status';
    };

export type ProviderUnavailableErrorCode =
  | 'writing_provider_unavailable'
  | 'speaking_provider_unavailable';

/** Maps a provider erasure answer to a step outcome with database-clock evidence. */
export function providerErasureOutcome(
  outcome: ProviderErasureAnswer,
  before: Date,
  after: Date,
  unavailableErrorCode: ProviderUnavailableErrorCode,
): StepOutcome {
  switch (outcome.kind) {
    case 'completed':
      return {
        kind: 'completed',
        evidence: {
          requested_at: before.toISOString(),
          confirmed_at: after.toISOString(),
          status: outcome.status,
        },
      };
    case 'retry':
      return {
        kind: 'unresolved',
        errorCode: unavailableErrorCode,
        notBefore: new Date(after.getTime() + outcome.retryAfterMs),
      };
    case 'action_required':
      return { kind: 'action_required', errorCode: outcome.errorCode };
  }
}
