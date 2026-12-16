import type {
  ErasureEnvironment,
  ErasureStepName,
  ErasureStepStatus,
  WorkflowStatus,
} from '@/modules/privacy/domain/end-user-erasure-steps';

export interface ClaimRow {
  readonly operation_id: string;
  readonly environment: ErasureEnvironment;
  readonly step_name: ErasureStepName;
  readonly claim_token: string;
  readonly cursor: unknown;
  readonly attempts: number;
  readonly organization_id: string;
  readonly end_user_id: string;
  readonly fence_started_at: Date;
}

export interface StatusWorkflowRow {
  readonly operation_id: string;
  readonly organization_id: string;
  readonly end_user_id: string;
  readonly status: WorkflowStatus;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly completed_at: Date | null;
}

export interface StatusStepRow {
  readonly environment: ErasureEnvironment;
  readonly step_name: ErasureStepName;
  readonly status: ErasureStepStatus;
  readonly attempts: number;
  readonly last_error_code: string | null;
  readonly completion_evidence: unknown;
  readonly updated_at: Date;
}
