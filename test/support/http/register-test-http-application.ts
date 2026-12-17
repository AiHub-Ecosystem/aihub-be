import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import type { TestingModule } from '@nestjs/testing';

import { generateRequestId } from '@/common/request-context/request-id';
import {
  type HttpApplicationDependencies,
  createHttpApplication,
} from '@/create-http-application';

/** Boots an HTTP spec through the same composition the application uses. */
export async function bootTestHttpApplication(
  moduleRef: TestingModule,
  dependencies: Partial<HttpApplicationDependencies> = {},
): Promise<NestFastifyApplication> {
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({ genReqId: () => generateRequestId() }),
  );
  registerTestHttpApplication(app, dependencies);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

/**
 * Installs the production HTTP composition in a spec. Tests override only the
 * dependencies the production bootstrap would resolve from Nest.
 */
export function registerTestHttpApplication(
  app: NestFastifyApplication,
  dependencies: Partial<HttpApplicationDependencies> = {},
): NestFastifyApplication {
  return createHttpApplication(app, {
    trustedProxyIp: '127.0.0.1',
    ...dependencies,
  });
}
