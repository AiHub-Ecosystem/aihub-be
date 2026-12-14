import { Logger } from '@nestjs/common';
import { MockAgent } from 'undici/index.js';

import type { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';

export let mockAgent!: MockAgent;
export let loggerError!: jest.SpiedFunction<Logger['error']>;

let activeCircuitBreakers: DownstreamCircuitBreakers | undefined;

export function trackCircuitBreakers(
  circuitBreakers: DownstreamCircuitBreakers,
): DownstreamCircuitBreakers {
  activeCircuitBreakers = circuitBreakers;
  return circuitBreakers;
}

/**
 * Per-test MockAgent + silenced Logger.error for every dispatcher spec file.
 * The published bindings are live: spec bodies read the current test's
 * instances by their bare names, as they did when the hooks lived inline.
 */
export function registerHttpOperationDispatcherHooks(): void {
  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(async () => {
    activeCircuitBreakers?.onApplicationShutdown();
    activeCircuitBreakers = undefined;
    await mockAgent.close();
    loggerError.mockRestore();
  });
}
