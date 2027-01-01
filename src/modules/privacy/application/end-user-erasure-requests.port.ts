import type {
  ErasureEnvironment,
  ErasureStepName,
  ErasureStepStatus,
  WorkflowStatus,
} from '@/modules/privacy/domain/end-user-erasure-steps';

export const END_USER_ERASURE_REQUESTS = Symbol('END_USER_ERASURE_REQUESTS');

export interface StartOrganizationEndUserErasureInput {
  readonly organizationId: string;
  readonly endUserId: string;
  readonly reference: string;
  readonly actorUserId: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

export type StartOrganizationEndUserErasureResult =
  | { readonly kind: 'caller_not_authorized' }
  | {
      readonly kind: 'started';
      readonly operationId: string;
      readonly status: WorkflowStatus;
      readonly created: boolean;
      readonly createdAt: Date;
    };

export interface OrganizationEndUserErasureStep {
  readonly environment: ErasureEnvironment;
  readonly stepName: ErasureStepName;
  readonly status: ErasureStepStatus;
  readonly updatedAt: Date;
}

export interface OrganizationEndUserErasureOperation {
  readonly operationId: string;
  readonly status: WorkflowStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
  readonly steps: readonly OrganizationEndUserErasureStep[];
}

export interface OrganizationErasureAccess {
  authorizeActiveManager(
    transaction: unknown,
    organizationId: string,
    actorUserId: string,
  ): Promise<boolean>;
  recordStartedAudit(
    transaction: unknown,
    input: {
      readonly organizationId: string;
      readonly actorUserId: string;
      readonly operationId: string;
      readonly requestId: string;
      readonly occurredAt: Date;
    },
  ): Promise<void>;
}

export interface EndUserErasureRequestsPort {
  startForOrganization(
    input: StartOrganizationEndUserErasureInput,
  ): Promise<StartOrganizationEndUserErasureResult>;
  findForOrganization(
    organizationId: string,
    operationId: string,
  ): Promise<OrganizationEndUserErasureOperation | undefined>;
}
