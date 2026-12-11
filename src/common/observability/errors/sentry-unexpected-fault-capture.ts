import * as Sentry from '@sentry/node';
import type { ErrorEvent, NodeOptions } from '@sentry/node';

import { internalError } from '@/common/errors/app-error';
import { TELEMETRY_FLUSH_MS } from '@/common/http/runtime/shutdown-budget';
import {
  type RuntimeConfiguration,
  getRuntimeConfiguration,
} from '@/config/runtime-configuration';
import type {
  UnexpectedFaultCapturePort,
  UnexpectedFaultInput,
} from './unexpected-fault-capture.port';

const SERVICE_NAME = 'aihub-be';
const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'request_id',
  'route_template',
  'request_environment',
  'runtime_tier',
]);
// Only the integrations error capture needs are installed (see the init call
// below): EventFilters drops internal SDK noise, FunctionToString keeps frame
// function names readable, LinkedErrors preserves the exception cause chain
// for grouping. Dedupe is deliberately absent — it drops consecutive identical
// exceptions client-side and would undercount bursts (#465). Everything else
// the SDK attaches by default (request data, console/http breadcrumbs,
// ContextLines source excerpts, framework OpenTelemetry instrumentations this
// app already owns, process sessions) stays out of the process entirely.

export interface SentryUnexpectedFaultCaptureOptions {
  readonly dsn: string | undefined;
  readonly environment: RuntimeConfiguration['AIHUB_RUNTIME_DATABASE_SCOPE'];
  readonly serviceName?: string | undefined;
  readonly revision?: string | undefined;
  readonly transport?: NodeOptions['transport'] | undefined;
  readonly exitProcess?: ((code: number) => void) | undefined;
  readonly flushTimeoutMs?: number | undefined;
}

export interface SentryUnexpectedFaultCapture
  extends UnexpectedFaultCapturePort {
  readonly enabled: boolean;
  handleUnhandledRejection(reason: unknown): void;
  handleUncaughtException(error: Error): void;
  installUnhandledHandlers(): () => void;
  closeUnexpectedFaults(): Promise<void>;
}

/**
 * Allowlist scrub applied to every outbound event (#465). The exception class
 * and stack frames survive; the message text does not, because an exception
 * message or cause can hold request data. Frames keep file/function/line and
 * lose local variables, request data, breadcrumbs, and SDK contexts outright.
 */
export function applyUnexpectedFaultAllowlist(event: ErrorEvent): ErrorEvent {
  delete event.message;
  delete event.logentry;
  delete event.request;
  delete event.user;
  delete event.extra;
  delete event.breadcrumbs;
  delete event.contexts;
  delete event.server_name;
  delete event.modules;
  delete event.spans;
  delete event.measurements;
  delete event.debug_meta;
  delete event.threads;
  delete event.transaction;
  delete event.sdkProcessingMetadata;
  if (event.tags !== undefined) {
    event.tags = Object.fromEntries(
      Object.entries(event.tags).filter(([name]) => ALLOWED_TAGS.has(name)),
    );
  }
  for (const value of event.exception?.values ?? []) {
    delete value.value;
    for (const frame of value.stacktrace?.frames ?? []) {
      delete frame.vars;
      delete frame.context_line;
      delete frame.pre_context;
      delete frame.post_context;
    }
  }
  return event;
}

export function createSentryUnexpectedFaultCapture(
  options: SentryUnexpectedFaultCaptureOptions,
): SentryUnexpectedFaultCapture {
  const dsn = options.dsn?.trim();
  const enabled = dsn !== undefined && dsn.length > 0;
  const serviceName = options.serviceName ?? SERVICE_NAME;
  const revision = options.revision?.trim();
  const release =
    revision !== undefined && /^\S{1,64}$/.test(revision)
      ? `${serviceName}@${revision}`
      : undefined;
  const flushTimeoutMs = options.flushTimeoutMs ?? TELEMETRY_FLUSH_MS;
  const exitProcess =
    options.exitProcess ??
    ((code: number): void => {
      process.exit(code);
    });

  if (enabled) {
    Sentry.initWithoutDefaultIntegrations({
      dsn,
      environment: options.environment,
      ...(release === undefined ? {} : { release }),
      includeLocalVariables: false,
      integrations: [
        Sentry.eventFiltersIntegration(),
        Sentry.functionToStringIntegration(),
        Sentry.linkedErrorsIntegration(),
      ],
      beforeSend: (event) => applyUnexpectedFaultAllowlist(event),
      ...(options.transport === undefined
        ? {}
        : { transport: options.transport }),
    });
  }

  function captureUnexpectedFault(input: UnexpectedFaultInput): void {
    if (!enabled) {
      return;
    }
    try {
      const tags = Object.fromEntries(
        [
          ['runtime_tier', options.environment],
          ['request_id', input.requestId],
          ['route_template', input.routeTemplate],
          ['request_environment', input.requestEnvironment],
        ].filter((entry): entry is [string, string] => entry[1] !== undefined),
      );
      Sentry.captureException(input.exception, { tags });
    } catch {
      // Capture must never break the request path it reports on.
    }
  }

  async function flushUnexpectedFaults(timeoutMs: number): Promise<boolean> {
    if (!enabled) {
      return true;
    }
    return Sentry.flush(timeoutMs);
  }

  let terminating = false;
  const terminate = async (exception: Error): Promise<void> => {
    if (!enabled || terminating) {
      return;
    }
    terminating = true;
    try {
      captureUnexpectedFault({ exception });
      await flushUnexpectedFaults(flushTimeoutMs);
    } finally {
      exitProcess(1);
    }
  };

  function handleUnhandledRejection(reason: unknown): void {
    void terminate(
      reason instanceof Error
        ? reason
        : internalError('Unhandled promise rejection with a non-Error value'),
    );
  }

  function handleUncaughtException(error: Error): void {
    void terminate(error);
  }

  function installUnhandledHandlers(): () => void {
    if (!enabled) {
      return (): void => undefined;
    }
    process.on('unhandledRejection', handleUnhandledRejection);
    process.on('uncaughtException', handleUncaughtException);
    return (): void => {
      process.off('unhandledRejection', handleUnhandledRejection);
      process.off('uncaughtException', handleUncaughtException);
    };
  }

  async function closeUnexpectedFaults(): Promise<void> {
    if (enabled) {
      await Sentry.close();
    }
  }

  return {
    enabled,
    captureUnexpectedFault,
    flushUnexpectedFaults,
    handleUnhandledRejection,
    handleUncaughtException,
    installUnhandledHandlers,
    closeUnexpectedFaults,
  };
}

let singleton: SentryUnexpectedFaultCapture | undefined;

/**
 * The single binding point for the process-wide capture. main.ts calls this
 * before Nest boots — like the OpenTelemetry module beside it — because the
 * unhandled handlers and the shutdown flush live outside the Nest lifecycle;
 * the metering module's provider factory calls it again and receives the same
 * instance. Initializing twice returns the first capture and rebinds nothing.
 */
export function initializeSentryUnexpectedFaultCapture(): SentryUnexpectedFaultCapture {
  if (singleton === undefined) {
    const configuration = getRuntimeConfiguration();
    singleton = createSentryUnexpectedFaultCapture({
      dsn: configuration.SENTRY_DSN,
      environment: configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
      serviceName: configuration.OTEL_SERVICE_NAME,
      revision: configuration.AIHUB_DEPLOYED_REVISION,
    });
  }
  return singleton;
}
