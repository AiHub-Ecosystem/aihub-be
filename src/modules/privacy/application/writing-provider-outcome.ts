import type { StepOutcome } from './end-user-erasure.port';

/** What the Writing erasure call answered; the CLI client returns this. */
export type WritingProviderAnswer =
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

/** Maps the Writing provider answer to a step outcome with database-clock evidence. */
export function writingProviderOutcome(
  outcome: WritingProviderAnswer,
  before: Date,
  after: Date,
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
        errorCode: 'writing_provider_unavailable',
        notBefore: new Date(after.getTime() + outcome.retryAfterMs),
      };
    case 'action_required':
      return { kind: 'action_required', errorCode: outcome.errorCode };
  }
}
