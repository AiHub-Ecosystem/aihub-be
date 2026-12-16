import { AppError } from '@/common/errors/app-error';
import type {
  EndUserErasureStatus,
  EndUserErasureStore,
} from '@/modules/privacy/application/end-user-erasure.port';

export interface EndUserErasureCliInput {
  readonly store: EndUserErasureStore;
  readonly organizationId: string;
  readonly endUserId: string;
  readonly actor?: string;
  readonly reason?: string;
  readonly emit?: (line: string) => void;
}

export interface StartEndUserErasureCliInput extends EndUserErasureCliInput {
  readonly reason: string;
  readonly actor: string;
  readonly reviewed: boolean;
  readonly organizationExists: (organizationId: string) => Promise<boolean>;
}

function emitStatus(
  emit: (line: string) => void,
  status: EndUserErasureStatus,
) {
  emit(
    `operation_id=${status.operationId} status=${status.status} created_at=${status.createdAt.toISOString()} updated_at=${status.updatedAt.toISOString()} completed_at=${status.completedAt?.toISOString() ?? '-'}`,
  );
  for (const step of status.steps) {
    emit(
      `environment=${step.environment} step_name=${step.stepName} status=${step.status} attempts=${step.attempts} last_error_code=${step.lastErrorCode ?? '-'} updated_at=${step.updatedAt.toISOString()} evidence=${JSON.stringify(step.evidence ?? {})}`,
    );
  }
}

/** `end-user:erase`; `--reviewed true` is checked before any write. */
export async function runStartEndUserErasureCommand(
  input: StartEndUserErasureCliInput,
): Promise<{ readonly operationId: string; readonly created: boolean }> {
  const emit = input.emit ?? console.log;
  if (!input.reviewed) {
    throw new AppError({
      code: 'INVALID_REQUEST',
      message: 'End-user erasure requires --reviewed true',
      retryable: false,
    });
  }
  if (!(await input.organizationExists(input.organizationId))) {
    throw new AppError({
      code: 'NOT_FOUND',
      message: 'Organization was not found',
      retryable: false,
    });
  }
  const result = await input.store.start({
    organizationId: input.organizationId,
    endUserId: input.endUserId,
    reason: input.reason,
    requestedBy: input.actor,
  });
  emit(`operation_id=${result.operationId} created=${String(result.created)}`);
  return result;
}

/** `end-user:erasure-status`; prints coarse state and one row per step. */
export async function runEndUserErasureStatusCommand(
  input: EndUserErasureCliInput,
): Promise<'found' | 'not_found'> {
  const emit = input.emit ?? console.log;
  const status = await input.store.status({
    organizationId: input.organizationId,
    endUserId: input.endUserId,
  });
  if (status === undefined) {
    emit('No end-user erasure workflow.');
    return 'not_found';
  }
  emitStatus(emit, status);
  return 'found';
}

/** `end-user:erase-resume`; re-arms unresolved and action-required steps. */
export async function runResumeEndUserErasureCommand(
  input: EndUserErasureCliInput & {
    readonly actor: string;
    readonly reason: string;
  },
): Promise<boolean> {
  const emit = input.emit ?? console.log;
  const moved = await input.store.resume(
    {
      organizationId: input.organizationId,
      endUserId: input.endUserId,
    },
    input.actor,
    input.reason,
  );
  emit(`resumed=${String(moved)}`);
  return moved;
}

/** `end-user:erase-abandon`; requires the support reason the audited row keeps. */
export async function runAbandonEndUserErasureCommand(
  input: EndUserErasureCliInput & {
    readonly reason: string;
    readonly actor: string;
  },
): Promise<boolean> {
  const emit = input.emit ?? console.log;
  if (input.reason.trim().length === 0) {
    throw new AppError({
      code: 'INVALID_REQUEST',
      message: 'End-user erasure abandon requires --reason',
      retryable: false,
    });
  }
  const abandoned = await input.store.abandon(
    {
      organizationId: input.organizationId,
      endUserId: input.endUserId,
    },
    input.actor,
    input.reason,
  );
  emit(`abandoned=${String(abandoned)}`);
  return abandoned;
}
