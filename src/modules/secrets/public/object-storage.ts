export { DEFAULT_SEAWEEDFS_ENDPOINT } from '@/config/runtime-configuration';

import { AppError } from '@/common/errors/app-error';
import type { ErrorCode } from '@/common/errors/error-code';
import { outageRetryAfterMs } from '@/common/errors/retry-jitter';
import { isRecord } from '@/common/is-record';
import { registry } from '@/common/observability/metrics/registry';
import { Counter, Gauge, Histogram } from '@prometheus-io/client';

let objectStorageQueueSource: (() => number) | undefined;
let objectStorageInFlightSource: (() => number) | undefined;

export type ObjectStorageFailureReason =
  | 'deadline'
  | 'cancelled'
  | 'connection_refused'
  | 'connection_timeout'
  | 'request_timeout'
  | 'bulkhead_exhausted'
  | 'unavailable';

export type ObjectStorageOperation =
  | 'get_object'
  | 'put_object'
  | 'head_object'
  | 'delete_object'
  | 'other';

export type ObjectStorageRequestOutcome = 'success' | 'failure' | 'cancelled';

const objectStorageFailures = new Counter({
  name: 'aihub_object_storage_failures_total',
  help: 'S3 call failures by bounded failure reason, without object or credential labels.',
  labelNames: ['reason'],
  registers: [registry],
});

const objectStorageRequestDuration = new Histogram({
  name: 'aihub_object_storage_request_duration_seconds',
  help: 'Object-storage request latency through response-body completion.',
  labelNames: ['operation', 'outcome'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [registry],
});

new Gauge({
  name: 'aihub_object_storage_queued_requests',
  help: 'S3 requests waiting for a socket in this process.',
  registers: [registry],
  collect() {
    const source = objectStorageQueueSource;
    if (source !== undefined) this.set(source());
  },
});

new Gauge({
  name: 'aihub_object_storage_in_flight_requests',
  help: 'S3 requests holding a socket or streaming response in this process.',
  registers: [registry],
  collect() {
    const source = objectStorageInFlightSource;
    if (source !== undefined) this.set(source());
  },
});

const objectStorageRequestLimit = new Gauge({
  name: 'aihub_object_storage_request_limit',
  help: 'Maximum concurrent S3 requests in this process.',
  registers: [registry],
});

export function recordObjectStorageRequest(
  operation: ObjectStorageOperation,
  outcome: ObjectStorageRequestOutcome,
  durationMs: number,
): void {
  objectStorageRequestDuration.observe(
    { operation, outcome },
    Number.isFinite(durationMs) ? Math.max(0, durationMs) / 1_000 : 0,
  );
}

export function recordObjectStorageFailure(
  reason: ObjectStorageFailureReason,
): void {
  objectStorageFailures.inc({ reason });
}

export function setObjectStorageQueueSource(source: () => number): void {
  objectStorageQueueSource = source;
}

export function setObjectStorageInFlightSource(
  source: () => number,
  requestLimit: number,
): void {
  objectStorageInFlightSource = source;
  objectStorageRequestLimit.set(requestLimit);
}

export function objectStorageNotFound(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const name = error['name'];
  const metadata = error['$metadata'];
  return (
    name === 'NotFound' ||
    (isRecord(metadata) && metadata['httpStatusCode'] === 404)
  );
}

/** Request callers supply their shared deadline; sweeps allow 30s per operation, including body reads. */
export function objectStorageSignal(): AbortSignal {
  return AbortSignal.timeout(30_000);
}

function failureReason(
  error: unknown,
  signal?: AbortSignal,
): ObjectStorageFailureReason {
  if (signal?.aborted === true) {
    const reason: unknown = signal.reason;
    return isRecord(reason) && reason['name'] === 'TimeoutError'
      ? 'deadline'
      : 'cancelled';
  }
  if (!isRecord(error)) return 'unavailable';
  if (
    'diagnostic' in error &&
    error['diagnostic'] === 'object_storage:bulkhead_exhausted'
  ) {
    return 'bulkhead_exhausted';
  }
  const message =
    'message' in error && typeof error['message'] === 'string'
      ? error['message']
      : '';
  // The SDK can wrap a transport error without copying its code.
  if (
    ('code' in error && error['code'] === 'ECONNREFUSED') ||
    message.includes('ECONNREFUSED')
  )
    return 'connection_refused';
  if ('name' in error && error['name'] === 'TimeoutError') {
    if (message.includes('did not establish a connection'))
      return 'connection_timeout';
    if (message.includes('requestTimeout')) return 'request_timeout';
  }
  return 'unavailable';
}

export function objectStorageUnavailable(
  code: Extract<
    ErrorCode,
    | 'AVATAR_STORAGE_UNAVAILABLE'
    | 'SPEAKING_AUDIO_STORAGE_UNAVAILABLE'
    | 'WRITING_CHART_STORAGE_UNAVAILABLE'
  >,
  message: string,
  cause?: unknown,
  signal?: AbortSignal,
): AppError {
  const reason = failureReason(cause, signal);
  if (cause !== undefined) recordObjectStorageFailure(reason);
  return new AppError({
    code,
    message,
    retryable: true,
    retryAfterMs: outageRetryAfterMs(),
    diagnostic: `object_storage:${reason}`,
    ...(cause === undefined ? {} : { cause }),
  });
}
