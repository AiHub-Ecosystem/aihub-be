import fastifyCookie from '@fastify/cookie';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Tracer } from '@opentelemetry/api';
import type { FastifyInstance } from 'fastify';

import { createAppFastifyProxyOptions } from './app-fastify-proxy-options';
import type { RetiredOperations } from './common/http/hooks/retired-operation.hook';
import { createAppFastifyErrorOptions } from './common/http/transport/framework-error-responses';
import { GracefulFastifyAdapter } from './common/http/transport/graceful-fastify-adapter';
import {
  CONNECTION_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
} from './common/http/transport/server-timeouts';
import { createRequestLogging } from './common/observability/logging/request-logger';
import { registerMetricsRoute } from './common/observability/metrics/metrics.route';
import { generateRequestId } from './common/request-context/request-id';
import { registerResendWebhookRawBodyHook } from './modules/auth/public/resend-webhook';
import { writeRequestCompletion } from './modules/metering/public/http-hooks';
import type { PublicApiMajorUsageSample } from './modules/metering/public/public-api-major-usage';
import type { UndeliveredResponseRecord } from './modules/metering/usage-recording/application/ports/undelivered-response-repository.port';
import { registerSpeakingJsonBodyCancellation } from './modules/speaking/public/fastify-speaking-json-body.hook';
import { registerSpeakingMultipartParser } from './modules/speaking/public/fastify-speaking-multipart.parser';
import type { WritingEmbedConcurrencyGate } from './modules/writing/public/http-hooks';
import {
  type ProcessPressureHookOptions,
  type SheddingHookOptions,
  registerRequestHooks,
} from './register-request-hooks';

const MAX_BODY_BYTES = 1024 * 1024;

/** Dependencies the HTTP layer needs from the application or its bootstrap. */
export interface HttpApplicationDependencies {
  readonly tracer?: Tracer | undefined;
  readonly trustedProxyIp: string | undefined;
  readonly listenSocket?: string | undefined;
  readonly logLevel?: string | undefined;
  readonly recordPublicApiMajorUsage?:
    | ((sample: PublicApiMajorUsageSample) => void)
    | undefined;
  readonly shedding?: SheddingHookOptions | undefined;
  readonly recordUndelivered?:
    | ((input: UndeliveredResponseRecord) => Promise<void>)
    | undefined;
  readonly pressure?: ProcessPressureHookOptions | undefined;
  readonly resolveResendWebhookSecret?: (() => string | undefined) | undefined;
  readonly flushTelemetry?: (() => Promise<void>) | undefined;
  readonly embedGate?: WritingEmbedConcurrencyGate | undefined;
  /** Absent in the bootstrap: the catalog decides. Specs of a retired handler empty it. */
  readonly retiredOperations?: RetiredOperations | undefined;
}

/**
 * The Fastify adapter and every transport hook AIHUB installs. The production
 * bootstrap and HTTP specs both build their application here, so a hook cannot
 * be added, removed, or reordered on one side only.
 */
export function createHttpApplication(
  app: NestFastifyApplication,
  dependencies: HttpApplicationDependencies,
): NestFastifyApplication {
  const instance = app.getHttpAdapter().getInstance();
  registerHttpTransport(instance, dependencies);
  return app;
}

/** Fastify options shared by the production bootstrap and HTTP specs. */
export function createHttpFastifyAdapter(
  dependencies: Pick<
    HttpApplicationDependencies,
    'flushTelemetry' | 'listenSocket' | 'logLevel' | 'trustedProxyIp'
  >,
): GracefulFastifyAdapter {
  return new GracefulFastifyAdapter(
    {
      ...createAppFastifyErrorOptions(writeRequestCompletion),
      ...createAppFastifyProxyOptions(
        dependencies.trustedProxyIp as string,
        dependencies.listenSocket,
      ),
      ...createRequestLogging(undefined, dependencies.logLevel),
      bodyLimit: MAX_BODY_BYTES,
      connectionTimeout: CONNECTION_TIMEOUT_MS,
      requestTimeout: REQUEST_TIMEOUT_MS,
      genReqId: () => generateRequestId(),
    },
    dependencies.flushTelemetry,
  );
}

function registerHttpTransport(
  instance: FastifyInstance,
  dependencies: HttpApplicationDependencies,
): void {
  registerRequestHooks(
    instance,
    dependencies.tracer,
    dependencies.recordPublicApiMajorUsage,
    dependencies.shedding,
    dependencies.recordUndelivered,
    dependencies.pressure,
    dependencies.embedGate,
    dependencies.retiredOperations,
  );

  void Reflect.apply(instance.register, instance, [fastifyCookie]);
  registerSpeakingMultipartParser(instance);
  registerSpeakingJsonBodyCancellation(instance);
  if (dependencies.resolveResendWebhookSecret !== undefined) {
    registerResendWebhookRawBodyHook(
      instance,
      dependencies.resolveResendWebhookSecret,
    );
  }
  registerMetricsRoute(instance);
}
