import type { OperationId } from '@/catalog/operations/operation-id';

export type OperationEnvironment = 'production' | 'sandbox';
export type OperationEnvironmentSelection = OperationEnvironment | 'both';
export type OperationSuspensionRefusal = 'suspended' | 'state_unavailable';

export interface OperationSuspensionSnapshot {
  readonly suspended: boolean;
  readonly revision: bigint;
}

export interface SetOperationSuspensionInput {
  readonly operation: OperationId;
  readonly environments: readonly OperationEnvironment[];
  readonly suspended: boolean;
  readonly reason: string;
  readonly actorUsername: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

export type SetOperationSuspensionResult =
  | {
      readonly kind: 'changed' | 'unchanged';
      readonly snapshots: readonly {
        readonly environment: OperationEnvironment;
        readonly snapshot: OperationSuspensionSnapshot;
      }[];
    }
  | { readonly kind: 'actor_invalid' };

export interface OperationSuspensionOperatorPort {
  setSuspension(
    input: SetOperationSuspensionInput,
  ): Promise<SetOperationSuspensionResult>;
  getSnapshot(
    operation: OperationId,
    environment: OperationEnvironment,
  ): Promise<OperationSuspensionSnapshot>;
}

export type OperationSuspensionRefusalRecorder = (
  operation: OperationId,
  environment: OperationEnvironment,
  reason: OperationSuspensionRefusal,
) => void;

export interface OperationSuspensionPort {
  isSuspended(
    operation: OperationId,
    environment: OperationEnvironment,
  ): Promise<boolean>;
}

export const OPERATION_SUSPENSION = Symbol('OPERATION_SUSPENSION');
export const OPERATION_SUSPENSION_REFUSAL_RECORDER = Symbol(
  'OPERATION_SUSPENSION_REFUSAL_RECORDER',
);
