import {
  type IdempotencyMode,
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import {
  type OperationId,
  isOperationId,
} from '@/catalog/operations/operation-id';
import { internalError } from '@/common/errors/app-error';

export const ORGANIZATION_INVITATION_CREATE_OPERATION =
  'organizations.invitations.create' as const;

export const ORGANIZATION_CREATE_OPERATION = 'organizations.create' as const;

export const ORGANIZATION_API_KEY_CREATE_OPERATION =
  'organizations.apiKeys.create' as const;

export const ORGANIZATION_API_KEY_ROTATE_OPERATION =
  'organizations.apiKeys.rotate' as const;

export const SPEAKING_GRADING_JOB_CREATE_OPERATION =
  'speaking.grading-jobs.create' as const;

/** Non-dispatch public route (#2412): attempts carry their own required key. */
export const PRACTICE_ATTEMPT_CREATE_OPERATION =
  'writing.practiceExercises.attempts.create' as const;

/** Internal iframe session route (#2594): isolated from customer API-key keys. */
export const EMBED_SESSION_ATTEMPT_CREATE_OPERATION =
  'writing.embedSessions.attempts.create' as const;

export type IdempotencyOperation =
  | OperationId
  | typeof ORGANIZATION_INVITATION_CREATE_OPERATION
  | typeof ORGANIZATION_CREATE_OPERATION
  | typeof ORGANIZATION_API_KEY_CREATE_OPERATION
  | typeof ORGANIZATION_API_KEY_ROTATE_OPERATION
  | typeof SPEAKING_GRADING_JOB_CREATE_OPERATION
  | typeof PRACTICE_ATTEMPT_CREATE_OPERATION
  | typeof EMBED_SESSION_ATTEMPT_CREATE_OPERATION;

export function idempotencyMode(
  operation: string,
  catalog: Readonly<
    Record<string, Pick<OperationDef, 'idempotency'>>
  > = OPERATION_CATALOG,
): IdempotencyMode {
  const injected = catalog[operation];
  if (injected !== undefined) return injected.idempotency;

  if (isOperationId(operation)) {
    return (
      catalog[operation]?.idempotency ??
      OPERATION_CATALOG[operation].idempotency
    );
  }

  if (
    operation === PRACTICE_ATTEMPT_CREATE_OPERATION ||
    operation === EMBED_SESSION_ATTEMPT_CREATE_OPERATION
  ) {
    return 'required';
  }
  if (
    operation === ORGANIZATION_INVITATION_CREATE_OPERATION ||
    operation === ORGANIZATION_CREATE_OPERATION ||
    operation === ORGANIZATION_API_KEY_CREATE_OPERATION ||
    operation === ORGANIZATION_API_KEY_ROTATE_OPERATION ||
    operation === SPEAKING_GRADING_JOB_CREATE_OPERATION
  ) {
    return 'optional';
  }

  throw internalError('Unknown idempotency operation');
}
