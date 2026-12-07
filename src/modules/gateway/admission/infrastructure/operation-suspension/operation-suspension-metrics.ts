import { Counter } from '@prometheus-io/client';

import type { OperationId } from '@/catalog/operations/operation-id';
import { registry } from '@/common/observability/metrics/metrics';
import type {
  OperationEnvironment,
  OperationSuspensionRefusal,
} from '@/modules/gateway/admission/application/operation-suspension.port';

const refusals = new Counter({
  name: 'aihub_operation_suspension_refusals_total',
  help: 'Model requests refused by operation suspension or unreadable suspension state.',
  labelNames: ['operation', 'environment', 'reason'],
  registers: [registry],
});

export function recordOperationSuspensionRefusal(
  operation: OperationId,
  environment: OperationEnvironment,
  reason: OperationSuspensionRefusal,
): void {
  refusals.inc({ operation, environment, reason });
}
