import type { StepOutcome } from '@/modules/privacy/application/end-user-erasure.port';
import type { ErasureStepStatus } from '@/modules/privacy/domain/end-user-erasure-steps';

interface OutcomeMapping {
  readonly status: ErasureStepStatus;
  readonly errorCode: string | null;
  readonly evidence: Record<string, unknown>;
}

/** The one place each outcome kind becomes a stored step result. */
export function outcomeMapping(outcome: StepOutcome): OutcomeMapping {
  switch (outcome.kind) {
    case 'completed':
      return {
        status: 'completed',
        errorCode: null,
        evidence: outcome.evidence,
      };
    case 'progress':
      return {
        status: 'pending',
        errorCode: null,
        evidence: outcome.evidence,
      };
    case 'unresolved':
      return {
        status: 'unresolved',
        errorCode: outcome.errorCode,
        evidence: {},
      };
    case 'action_required':
      return {
        status: 'action_required',
        errorCode: outcome.errorCode,
        evidence: {},
      };
    case 'held':
      return { status: 'held', errorCode: null, evidence: {} };
  }
}
