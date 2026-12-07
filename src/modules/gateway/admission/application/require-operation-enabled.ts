import type { OperationId } from '@/catalog/operations/operation-id';
import { AppError } from '@/common/errors/app-error';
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
