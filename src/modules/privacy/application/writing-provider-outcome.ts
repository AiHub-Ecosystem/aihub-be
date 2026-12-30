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

/** Maps one provider answer to a step outcome using the database clock. */
export function providerErasureOutcome(
  outcome: ProviderErasureAnswer,
  before: Date,
  after: Date,
  providerUnavailableErrorCode: string,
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
        errorCode: providerUnavailableErrorCode,
        notBefore: new Date(after.getTime() + outcome.retryAfterMs),
      };
    case 'action_required':
      return { kind: 'action_required', errorCode: outcome.errorCode };
  }
}

/** Keeps Writing's existing outcome code. */
export function writingProviderOutcome(
  outcome: ProviderErasureAnswer,
  before: Date,
  after: Date,
): StepOutcome {
  return providerErasureOutcome(
    outcome,
    before,
    after,
    'writing_provider_unavailable',
  );
}
