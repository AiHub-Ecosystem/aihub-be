import { Gauge } from '@prometheus-io/client';

import { isOperationId } from '@/catalog/operations/operation-id';
import { registry } from '@/common/observability/metrics/metrics';

export const WRITING_PRACTICE_PREVIEW_BREAKER =
  'writing.v2.practice-sessions.micro-exercises.create:preview';

const breakerState = new Gauge({
  name: 'aihub_breaker_state',
  help: 'Downstream circuit breaker state by operation: 0 closed, 1 open, 2 half-open.',
  labelNames: ['operation'],
  registers: [registry],
});

export function setDownstreamBreakerState(
  operation: string,
  state: 0 | 1 | 2,
): void {
  if (
    !isOperationId(operation) &&
    operation !== WRITING_PRACTICE_PREVIEW_BREAKER
  )
    return;
  breakerState.set({ operation }, state);
}
