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
import { TELEMETRY_FLUSH_MS } from './common/http/runtime/shutdown-budget';
import { prepareSocketListener } from './common/http/transport/unix-socket-listener';
import {
  ConfigurationBootstrapError,
  bootstrapConfiguration,
} from './config/bootstrap-configuration';
import { getRuntimeConfiguration } from './config/runtime-configuration';
import {
  createHttpApplication,
  createHttpFastifyAdapter,
} from './create-http-application';
import { recordTierOutcome } from './modules/gateway/public/http-hooks';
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
    createHttpFastifyAdapter({
      trustedProxyIp: configuration.AIHUB_TRUSTED_PROXY_IP,
      listenSocket,
      logLevel: configuration.LOG_LEVEL,
      flushTelemetry: async () => {
        await faultCapture.flushUnexpectedFaults(TELEMETRY_FLUSH_MS);
        await shutdownOpenTelemetry();
      },
    }),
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

  const publicApiMajorUsage = app.get<PublicApiMajorUsageBuffer>(
    PUBLIC_API_MAJOR_USAGE_BUFFER,
    { strict: false },
  );
  const meteringFinalizer = app.get<MeteringFinalizerPort>(METERING_FINALIZER, {
    strict: false,
  });
  const secrets = app.get<RuntimeSecretProvider>(RUNTIME_SECRET_PROVIDER);
  const fastify = app.getHttpAdapter().getInstance();
  createHttpApplication(app, {
    tracer: requestTracer,
    trustedProxyIp: configuration.AIHUB_TRUSTED_PROXY_IP,
    listenSocket,
    recordPublicApiMajorUsage: (sample) => publicApiMajorUsage.record(sample),
    shedding: {
      level: app.get<SheddingLevelPort>(SHEDDING_LEVEL, { strict: false }),
      record: recordTierOutcome,
    },
    recordUndelivered: async (input) => {
      await meteringFinalizer.recordUndeliveredResponse(input);
    },
    pressure: {
      pressure: app.get<ProcessPressurePort>(PROCESS_PRESSURE, {
        strict: false,
      }),
      record: app.get<CapacityRefusalRecorder>(CAPACITY_REFUSAL_RECORDER, {
        strict: false,
      }),
    },
    resolveResendWebhookSecret: () =>
      secrets.getSnapshot().resend.webhookSecret,
  });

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
