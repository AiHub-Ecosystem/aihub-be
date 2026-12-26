import {
  OPERATION_CATALOG,
  isModelOperation,
} from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
import {
  AIHUB_ENVIRONMENT,
  type AihubEnvironment,
} from '@/common/request-context/aihub-environment';
import type {
  OperationEnvironment,
  OperationSuspensionPort,
  OperationSuspensionRefusal,
  OperationSuspensionRefusalRecorder,
} from './operation-suspension.port';

export type { OperationSuspensionRefusal } from './operation-suspension.port';

export class OperationSuspensionRefusalError extends AppError {
  constructor(readonly reason: OperationSuspensionRefusal) {
    super({
      code: 'AI_SERVICE_UNAVAILABLE',
      message: 'AI service is temporarily unavailable',
      retryable: true,
      localRefusal: true,
    });
  }
}

export async function requireOperationEnabled(
  port: OperationSuspensionPort,
  operation: OperationId,
  environment: OperationEnvironment,
  recordRefusal: OperationSuspensionRefusalRecorder,
): Promise<void> {
  let suspended: boolean;
  try {
    suspended = await port.isSuspended(operation, environment);
  } catch {
    recordRefusal(operation, environment, 'state_unavailable');
    throw new OperationSuspensionRefusalError('state_unavailable');
  }
  if (suspended) {
    recordRefusal(operation, environment, 'suspended');
    throw new OperationSuspensionRefusalError('suspended');
  }
}

/** The suspension environment an operation runs in, from a request tier. */
export function operationSuspensionEnvironment(
  environment: AihubEnvironment,
): OperationEnvironment {
  return environment === AIHUB_ENVIRONMENT.sandbox ? 'sandbox' : 'production';
}

/**
 * The one model-operation gate (ADR-0221): only a model-metered catalog
 * operation is checked, in the environment it runs in. An operation
 * registered only as an adapter has no catalog entry and is never gated.
 * Both check points the ADR requires (before admission, and before an
 * outbound send) call this, so which operations are gated is decided once.
 */
export async function requireModelOperationEnabled(
  port: OperationSuspensionPort,
  operation: OperationId,
  requestEnvironment: AihubEnvironment,
  recordRefusal: OperationSuspensionRefusalRecorder,
): Promise<void> {
  if (!Object.hasOwn(OPERATION_CATALOG, operation)) return;
  if (!isModelOperation(operation)) return;
  await requireOperationEnabled(
    port,
    operation,
    operationSuspensionEnvironment(requestEnvironment),
    recordRefusal,
  );
}
