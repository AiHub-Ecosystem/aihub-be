import { Logger } from '@nestjs/common';

import type {
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { OperationId } from '@/catalog/operations/operation-id';
import type { DownstreamAdapter } from '@/downstream/downstream-adapter';
import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import type { SandboxDispatchBudgetPort } from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { GuardedOperationDispatcher } from '@/modules/gateway/dispatch/application/dispatcher/guarded-operation-dispatcher';
import type { OperationDispatcherPort } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type { InternalTokenIssuerPort } from '@/modules/gateway/dispatch/application/internal-token-issuer.port';
import { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import {
  DISPATCHER_LOG_CONTEXT,
  HttpOperationTransport,
} from '@/modules/gateway/dispatch/infrastructure/dispatcher/http-operation-dispatcher';
import type { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { metricsDispatchObserver } from '@/modules/gateway/dispatch/infrastructure/metrics-dispatch-observer';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import type { DispatchAttemptRecordPort } from '@/modules/metering/public/dispatch-attempts';

export type ProductionOperationDispatcher = OperationDispatcherPort;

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
    { hasActiveSignal: () => false },
    () => undefined,
  );
}
