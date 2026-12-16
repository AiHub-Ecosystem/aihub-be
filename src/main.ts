import { GracefulFastifyAdapter } from './common/http/transport/graceful-fastify-adapter';

import fastifyCookie from '@fastify/cookie';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger as PinoNestLogger } from 'nestjs-pino';

import { isRecord } from '@/common/is-record';
import {
  CAPACITY_REFUSAL_RECORDER,
  type CapacityRefusalRecorder,
  PROCESS_PRESSURE,
  type ProcessPressurePort,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import {
  SHEDDING_LEVEL,
  type SheddingLevelPort,
} from '@/modules/gateway/admission/application/shedding/shedding-level.port';
import { createAppFastifyProxyOptions } from './app-fastify-proxy-options';
import { TELEMETRY_FLUSH_MS } from './common/http/runtime/shutdown-budget';
import { createAppFastifyErrorOptions } from './common/http/transport/framework-error-responses';
import {
  CONNECTION_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
} from './common/http/transport/server-timeouts';
import { prepareSocketListener } from './common/http/transport/unix-socket-listener';
import { createRequestLogging } from './common/observability/logging/request-logger';
import { registerMetricsRoute } from './common/observability/metrics/metrics.route';
import { generateRequestId } from './common/request-context/request-id';
import {
  ConfigurationBootstrapError,
  bootstrapConfiguration,
} from './config/bootstrap-configuration';
import { getRuntimeConfiguration } from './config/runtime-configuration';
import { registerResendWebhookRawBodyHook } from './modules/auth/public/resend-webhook';
import { recordTierOutcome } from './modules/gateway/public/http-hooks';
import { writeRequestCompletion } from './modules/metering/public/http-hooks';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from './modules/metering/public/metering-finalizer';
import {
  PUBLIC_API_MAJOR_USAGE_BUFFER,
  type PublicApiMajorUsageBuffer,
} from './modules/metering/public/public-api-major-usage';
import {
  RUNTIME_SECRET_PROVIDER,
  type RuntimeSecretProvider,
} from './modules/secrets/application/runtime-secret-provider.port';
import { registerSpeakingJsonBodyCancellation } from './modules/speaking/public/fastify-speaking-json-body.hook';
import { registerSpeakingMultipartParser } from './modules/speaking/public/fastify-speaking-multipart.parser';
import { registerRequestHooks } from './register-request-hooks';

const MAX_BODY_BYTES = 1024 * 1024;

export async function bootstrap(): Promise<void> {
  bootstrapConfiguration();
  const [
    { requestTracer, shutdownOpenTelemetry },
    sentryFaultCapture,
    { AppModule },
  ] = await Promise.all([
    import('./common/observability/tracing/open-telemetry'),
    import('./common/observability/errors/sentry-unexpected-fault-capture'),
    import('./app.module'),
  ]);
  const faultCapture =
    sentryFaultCapture.initializeSentryUnexpectedFaultCapture();
  faultCapture.installUnhandledHandlers();
  const configuration = getRuntimeConfiguration();
  const listenSocket = configuration.AIHUB_LISTEN_SOCKET;

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new GracefulFastifyAdapter(
      {
        // Router and parser rejections answer with the same envelope, headers,
        // and completion event the normal path writes.
        ...createAppFastifyErrorOptions(writeRequestCompletion),
        ...createAppFastifyProxyOptions(
          configuration.AIHUB_TRUSTED_PROXY_IP as string,
          listenSocket,
        ),
        // The structured request log, on Fastify's own Pino. One line per
        // response, built by the metering module's completion hook below.
        ...createRequestLogging(),
        // Outer ceiling only. Each operation carries its own `maxBodyBytes`.
        bodyLimit: MAX_BODY_BYTES,
        connectionTimeout: CONNECTION_TIMEOUT_MS,
        requestTimeout: REQUEST_TIMEOUT_MS,
        // Makes `request.id` the canonical AIHUB request id, so the exception
        // filter and every log line agree without extra middleware. Client-sent
        // ids are never trusted; correlation travels in `X-Correlation-Id`.
        genReqId: () => generateRequestId(),
      },
      async () => {
        await faultCapture.flushUnexpectedFaults(TELEMETRY_FLUSH_MS);
        await shutdownOpenTelemetry();
      },
    ),
    { bufferLogs: true },
  );
  app.useLogger(app.get(PinoNestLogger));

  app.enableShutdownHooks(undefined, { useProcessExit: true });

  if (process.send) {
    process.on('message', (message) => {
      if (
        message === 'shutdown' ||
        (isRecord(message) && message['type'] === 'shutdown')
      ) {
        process.emit('SIGTERM');
      }
    });
  }

  const fastify = app.getHttpAdapter().getInstance();

  // Ingress timing must precede plugins that do request work in onRequest,
  // including cookie parsing. registerRequestHooks registers its timer first.
  const publicApiMajorUsage = app.get<PublicApiMajorUsageBuffer>(
    PUBLIC_API_MAJOR_USAGE_BUFFER,
    { strict: false },
  );
  const meteringFinalizer = app.get<MeteringFinalizerPort>(METERING_FINALIZER, {
    strict: false,
  });
  registerRequestHooks(
    fastify,
    requestTracer,
    (sample) => publicApiMajorUsage.record(sample),
    {
      level: app.get<SheddingLevelPort>(SHEDDING_LEVEL, { strict: false }),
      record: recordTierOutcome,
    },
    async (input) => {
      await meteringFinalizer.recordUndeliveredResponse(input);
    },
    {
      pressure: app.get<ProcessPressurePort>(PROCESS_PRESSURE, {
        strict: false,
      }),
      record: app.get<CapacityRefusalRecorder>(CAPACITY_REFUSAL_RECORDER, {
        strict: false,
      }),
    },
  );

  await Reflect.apply(fastify.register, fastify, [fastifyCookie]);

  registerSpeakingMultipartParser(fastify);
  registerSpeakingJsonBodyCancellation(fastify);
  const secrets = app.get<RuntimeSecretProvider>(RUNTIME_SECRET_PROVIDER);
  registerResendWebhookRawBodyHook(
    fastify,
    () => secrets.getSnapshot().resend.webhookSecret,
  );

  // Registered after the hooks so the scrape itself is counted on response;
  // its increment appears in the following scrape, after this body is sent.
  registerMetricsRoute(fastify);

  // No global prefix: the operation catalog carries the full public path
  // (`/v1/ielts/writing/task1/grade`) so it stays the single source of truth and
  // matches the D1 contract verbatim. A prefix here would produce `/v1/v1/...`.
  // `/health` stays unversioned because probes are infrastructure, not API.
  //
  // With a socket, the reverse proxy uses it and the TCP listener stays on
  // loopback for in-container health checks: forwarded addresses are trusted
  // from any peer of either listener, so neither may be reachable by others.
  const openSocket =
    listenSocket === undefined
      ? undefined
      : prepareSocketListener(fastify, listenSocket);
  await app.listen(
    configuration.PORT,
    listenSocket === undefined ? '0.0.0.0' : '127.0.0.1',
  );
  await openSocket?.open();
}

void bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const isConfigurationError = error instanceof ConfigurationBootstrapError;
  console.error(
    JSON.stringify({
      level: 'error',
      event: isConfigurationError
        ? 'configuration_error'
        : 'application_boot_error',
      message: `${isConfigurationError ? 'Nest configuration error' : 'Application startup error'}: ${message.replace(/[\r\n]+/g, ' ')}`,
    }),
  );
  process.exitCode = 1;
});
