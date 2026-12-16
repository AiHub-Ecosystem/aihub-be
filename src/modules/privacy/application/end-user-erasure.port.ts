import type {
  ErasureEnvironment,
  ErasureStepName,
  ErasureStepStatus,
  WorkflowStatus,
} from '@/modules/privacy/domain/end-user-erasure-steps';

import type { ErasureSubject } from '@/modules/idempotency/application/subject-erasure.port';

/** One Organization and End-User ID pair under erasure. */
export type { ErasureSubject };

export interface StepClaim {
  readonly operationId: string;
  readonly environment: ErasureEnvironment;
  readonly stepName: ErasureStepName;
  readonly claimToken: string;
  readonly subject: ErasureSubject;
  readonly fenceStartedAt: Date;
  readonly cursor: unknown;
  readonly attempts: number;
}

export type StepOutcome =
  /** This step is finished; evidence holds counts and safe codes only. */
  | { readonly kind: 'completed'; readonly evidence: Record<string, unknown> }
  /** More batches remain; a cursor carries the keyset position forward. */
  | {
      readonly kind: 'progress';
      readonly evidence: Record<string, unknown>;
      readonly cursor?: unknown;
    }
  /** Retried on a later sweep, optionally not before a stated instant. */
  | {
      readonly kind: 'unresolved';
      readonly errorCode: string;
      readonly notBefore?: Date;
    }
  /** Needs a human or a missing contract; never retried automatically. */
  | { readonly kind: 'action_required'; readonly errorCode: string }
  /** Waiting, e.g. on retention or another environment's step; re-evaluated. */
  | { readonly kind: 'held' };

export interface ErasureStepStatusView {
  readonly environment: ErasureEnvironment;
  readonly stepName: string;
  readonly status: ErasureStepStatus;
  readonly attempts: number;
  readonly lastErrorCode: string | null;
  readonly evidence: unknown;
  readonly updatedAt: Date;
}

export interface EndUserErasureStatus {
  readonly operationId: string;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly status: WorkflowStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
  readonly steps: readonly ErasureStepStatusView[];
}

export interface EndUserErasureStore {
  /** Creates the workflow and every step, or returns the active one. */
  start(input: {
    readonly organizationId: string;
    readonly endUserId: string;
    readonly reason: string;
    readonly requestedBy: string;
  }): Promise<{ readonly operationId: string; readonly created: boolean }>;
  isFenced(subject: ErasureSubject): Promise<boolean>;
  /** Postgres clock shared by leases, drain age and retry deadlines (D3). */
  now(): Promise<Date>;
  /** An active Organization must exist before a workflow can start (D1). */
  activeOrganizationExists(organizationId: string): Promise<boolean>;
  claim(
    environment: ErasureEnvironment,
    worker: string,
    limit: number,
  ): Promise<readonly StepClaim[]>;
  record(claim: StepClaim, outcome: StepOutcome): Promise<boolean>;
  finalize(operationId: string): Promise<WorkflowStatus>;
  status(subject: ErasureSubject): Promise<EndUserErasureStatus | undefined>;
  /** Re-arms unresolved and action_required steps; true when any moved. */
  resume(
    subject: ErasureSubject,
    actor: string,
    reason: string,
  ): Promise<boolean>;
  abandon(
    subject: ErasureSubject,
    actor: string,
    reason: string,
  ): Promise<boolean>;
}
