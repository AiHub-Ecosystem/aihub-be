import type { Tracer } from '@opentelemetry/api';
import type { FastifyInstance } from 'fastify';

import type {
  CapacityRefusalRecorder,
  ProcessPressurePort,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import type { SheddingLevelPort } from '@/modules/gateway/admission/application/shedding/shedding-level.port';
import { registerBodySizeGuard } from './common/http/hooks/body-size.hook';
import { registerMeteredGetHeadGuard } from './common/http/hooks/metered-get-head.hook';
import { registerRequestIdResponseHeader } from './common/http/hooks/request-id-response-header.hook';
import { registerRequestLifecycle } from './common/http/hooks/request-lifecycle.hook';
import { registerRequestTiming } from './common/http/hooks/request-timing.hook';
import { registerRequestTracing } from './common/http/hooks/request-tracing.hook';
import {
  type RetiredOperations,
  registerRetiredOperationGuard,
} from './common/http/hooks/retired-operation.hook';
import { registerSecurityHeaders } from './common/http/hooks/security-headers.hook';
import { isShuttingDown } from './common/http/runtime/background-work-drain';
import {
  type RequestTier,
  registerProcessPressureGuard,
  registerSheddingGuard,
} from './modules/gateway/public/http-hooks';
import { registerRequestCompletionHooks } from './modules/metering/public/http-hooks';
import type { PublicApiMajorUsageSample } from './modules/metering/public/public-api-major-usage';
import type { UndeliveredResponseRecord } from './modules/metering/usage-recording/application/ports/undelivered-response-repository.port';
import {
  WritingEmbedConcurrencyGate,
  registerWritingEmbedConcurrencyGate,
} from './modules/writing/public/http-hooks';

/** Prioritized load shedding, bound to wherever the gateway reports its tiers. */
export interface SheddingHookOptions {
  readonly level: SheddingLevelPort;
  readonly record: (tier: RequestTier, outcome: 'admitted' | 'shed') => void;
}

/** Process-pressure refusal, bound to the governor's in-memory state. */
export interface ProcessPressureHookOptions {
  readonly pressure: ProcessPressurePort;
  readonly record: CapacityRefusalRecorder;
}

/**
 * Every Fastify hook the application runs around a request, in the order the
 * bootstrap registers them. One function so the test of the shipped request log
 * runs the same set, in the same order, rather than a copy that can drift.
 *
 * Registered directly on the raw Fastify instance rather than through Nest's
 * own middleware/guard pipeline, so each runs before the body is parsed.
 */
export function registerRequestHooks(
  instance: FastifyInstance,
  tracer: Tracer | undefined,
  recordPublicApiMajorUsage?: (sample: PublicApiMajorUsageSample) => void,
  shedding?: SheddingHookOptions,
  recordUndelivered?: (input: UndeliveredResponseRecord) => Promise<void>,
  pressure?: ProcessPressureHookOptions,
  embedGate: WritingEmbedConcurrencyGate = new WritingEmbedConcurrencyGate({
    isShuttingDown,
  }),
  retiredOperations?: RetiredOperations,
): void {
  // Capture ingress before tracing, body-size rejection, parsing, and Nest guards.
  registerRequestTiming(instance);

  // Start the root span before other request hooks. Route templates keep paths
  // bounded and prevent raw request URLs or query values entering traces.
  if (tracer !== undefined) {
    registerRequestTracing(instance, tracer);
  }

  // After tracing so a refused request still carries a span, and before the
  // body-size guard so neither reads a body for a request it will refuse.
  // Process pressure runs first: it and shedding read different sources, and
  // whoever refuses first is the only one that records the refusal.
  if (pressure !== undefined) {
    registerProcessPressureGuard(instance, pressure.pressure, pressure.record);
  }
  if (shedding !== undefined) {
    registerSheddingGuard(instance, shedding.level, shedding.record);
  }

  registerRetiredOperationGuard(instance, retiredOperations);
  registerMeteredGetHeadGuard(instance);
  registerBodySizeGuard(instance);
  registerRequestLifecycle(instance);
  registerWritingEmbedConcurrencyGate(instance, embedGate);
  registerSecurityHeaders(instance);
  registerRequestIdResponseHeader(instance);

  // Registered last: tracing owns the span this line names, and the lifecycle
  // hook must already have let the `onResponse` chain through to reach it.
  // The major-usage recorder is absent in specs that run the hooks without
  // the Metering module's buffer.
  registerRequestCompletionHooks(
    instance,
    recordPublicApiMajorUsage,
    recordUndelivered,
  );
}
