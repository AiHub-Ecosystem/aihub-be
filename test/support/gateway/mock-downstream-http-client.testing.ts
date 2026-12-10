import type { TestingModuleBuilder } from '@nestjs/testing';

import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';

/**
 * Registers a real `DownstreamHttpClient` backed by a mock transport agent
 * (#1819). Presentation-layer specs stay free of the concrete gateway
 * infrastructure import; the construction lives here in test support.
 */
export function overrideMockDownstreamHttpClient(
  builder: TestingModuleBuilder,
  ...args: ConstructorParameters<typeof DownstreamHttpClient>
): TestingModuleBuilder {
  return builder
    .overrideProvider(DownstreamHttpClient)
    .useValue(new DownstreamHttpClient(...args));
}
