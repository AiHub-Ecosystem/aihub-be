import { Logger } from '@nestjs/common';

import type {
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operation-contract';
import type { OperationId } from '@/catalog/operation-id';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import { DispatchAttemptPolicy } from '@/modules/gateway/application/dispatch/dispatch-attempt-policy';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/application/dispatch/downstream-retry-budget.port';
import { GuardedOperationDispatcher } from '@/modules/gateway/application/dispatch/guarded-operation-dispatcher';
import type { InternalTokenIssuerPort } from '@/modules/gateway/application/dispatch/internal-token-issuer.port';
import type { OperationDispatcherPort } from '@/modules/gateway/application/dispatch/operation-dispatcher.port';
import { SandboxAdmission } from '@/modules/gateway/application/sandbox-admission';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/application/sandbox-dispatch-budget.port';
import { DownstreamCircuitBreakers } from '@/modules/gateway/infrastructure/dispatch/downstream-circuit-breakers';
import type { DownstreamHttpClient } from '@/modules/gateway/infrastructure/dispatch/downstream-http.client';
import {
  DISPATCHER_LOG_CONTEXT,
  HttpOperationTransport,
} from '@/modules/gateway/infrastructure/dispatch/http-operation-dispatcher';
import { metricsDispatchObserver } from '@/modules/gateway/infrastructure/dispatch/metrics-dispatch-observer';
import type { DispatchAttemptRecordPort } from '@/modules/metering/public/dispatch-attempts';

/**
 * The dispatcher `GatewayModule` provides, wired by hand for a test: the same
 * transport, policy, and metrics, with the HTTP client and stores faked.
 */
export function createHttpOperationDispatcher<
  M extends OperationContractShape = OperationContractMap,
>(
  httpClient: DownstreamHttpClient,
  tokenIssuer: InternalTokenIssuerPort,
  adapters: readonly DownstreamAdapter<unknown, unknown>[],
  dispatchAttempts: DispatchAttemptRecordPort,
  sandboxBudget?: SandboxDispatchBudgetPort,
  retryBudget?: DownstreamRetryBudgetPort,
  random: () => number = Math.random,
  circuitBreakers = new DownstreamCircuitBreakers(),
  retryAfter503Safe?: (operation: OperationId) => boolean,
): OperationDispatcherPort<M> {
  const logger = new Logger(DISPATCHER_LOG_CONTEXT);
  const warn = (event: string): void => logger.warn({ event });
  const transport = new HttpOperationTransport<M>(
    httpClient,
    tokenIssuer,
    adapters,
    circuitBreakers,
  );
  const policy = new DispatchAttemptPolicy(
    retryBudget,
    (error) => transport.isRetryablePreSendConnectionFailure(error),
    (operation, reason) =>
      metricsDispatchObserver.downstreamRetryEvent(operation, reason),
    random,
    undefined,
    undefined,
    retryAfter503Safe,
  );
  return new GuardedOperationDispatcher<M>(
    transport,
    dispatchAttempts,
    new SandboxAdmission(sandboxBudget, warn),
    metricsDispatchObserver,
    warn,
    policy,
    undefined,
    { isSuspended: async () => false },
    () => undefined,
  );
}
