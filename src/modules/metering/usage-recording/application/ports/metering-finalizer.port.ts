import type { OperationId } from '@/catalog/operations/operation-id';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type { UndeliveredResponseRecord } from '@/modules/metering/usage-recording/application/ports/undelivered-response-repository.port';

export type MeteringOutcome =
  | 'success'
  | 'client_error'
  | 'downstream_error'
  | 'internal_error';

export type MeteringStatus =
  | 'complete'
  | 'missing_usage'
  | 'not_applicable'
  | 'quota_unverified';

/**
 * Which event a Metering record bills (ADR-0097). `response` is the request
 * the caller received an answer to. `background_completion` is the one charge
 * for a grading AIHUB finished after it had already answered `504` — and,
 * since ADR-0256, also the non-billable settlement (`billable_requests = 0`)
 * for a background result whose storage gave up; the `504` record itself
 * stays a `response` and stays non-billable.
 */
export type BillingBasis = 'response' | 'background_completion';

export interface MeteringUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export interface MeteringModel {
  readonly provider: string;
  readonly name: string;
}

export interface MeteringTelemetry {
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly aiProcessingMs?: number;
}

export interface MeteringFinalizeInput {
  readonly requestId: string;
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly actorId?: string;
  readonly operation: OperationId;
  readonly environment: AihubEnvironment;
  readonly outcome: MeteringOutcome;
  readonly httpStatus: number;
  readonly errorCode?: string;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly totalMs: number;
  readonly downstreamMs?: number;
  readonly aiProcessingMs?: number;
  readonly idempotentReplay?: boolean;
  readonly modelCalled?: boolean;
  readonly quotaTracked?: boolean;
  readonly quotaUnverified?: boolean;
  /** Event time used for billing month when work completes asynchronously. */
  readonly occurredAt?: Date;
  /** Defaults to `response`. */
  readonly billingBasis?: BillingBasis;
  /**
   * Called once the quota mutation is done and the record's status is decided,
   * before the write and whatever its outcome. For a caller settling a quota
   * reservation, which a lost row must not leave in place (ADR-0159).
   */
  readonly onRecordResolved?: (status: MeteringStatus) => void;
  /**
   * Called with the status the record was finally written with, after every
   * mutation the finalizer applies. Not called when the usage write fails or
   * times out, because no row is confirmed (#646).
   *
   * The port returns `void`, so without this a reader that needs the persisted
   * status has no way to learn it and recomputes one that can disagree with
   * the record. The callback keeps that knowledge inside metering instead of
   * exposing the record, which stays internal (ADR-0016).
   */
  readonly onStatusWritten?: (status: MeteringStatus) => void;
  /**
   * Called with whether the record being written bills, alongside
   * `onStatusWritten`, for the same reason: the abort hook that watches for
   * an Undelivered response needs the persisted truth, not a recomputation.
   */
  readonly onBillableWritten?: (billable: boolean) => void;
  /**
   * The connection already closed before the response could be sent
   * (ADR-0258). Only a record that bills leaves an Undelivered response row.
   */
  readonly connectionAbortedBeforeResponse?: boolean;
}

/**
 * What became of the usage row. Only `landed` confirms a durable record.
 * `failed` left no row; `timeout` stopped waiting for an insert that may
 * still land, so a caller must treat it as unconfirmed (#945).
 */
export type MeteringWriteResult = 'landed' | 'failed' | 'timeout';

export interface MeteringFinalizerPort {
  /**
   * Writes the record and reports whether its row is durable. A failed write
   * is a result, not a rejection, so it never reaches the customer response.
   * Finalizing the same request again is safe: the insert keeps one row per
   * request ID and the quota counter counts a request once.
   */
  finalize(input: MeteringFinalizeInput): Promise<MeteringWriteResult>;
  /**
   * Records an Undelivered response detected after the Metering record was
   * already written (the client left while the reply was being sent).
   * A failed insert counts a metric and is treated as delivered, so this
   * never rejects into the request path.
   */
  recordUndeliveredResponse(input: UndeliveredResponseRecord): Promise<void>;
}

/**
 * The Metering evidence stored with a result (ADR-0257, #510): everything
 * the recovery sweep needs to rebuild the original `usage_records` row when
 * the normal finalization write was lost or the process died before it. It
 * is the finalizer input in its JSON form (`occurredAt` is an ISO string),
 * plus the billable flag the sweep must write: 1 only when the caller can
 * read the result, 0 for a late completion on a job already ended `failed`.
 */
export interface StoredMeteringEvidence {
  readonly requestId: string;
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly actorId?: string;
  readonly operation: OperationId;
  readonly environment: AihubEnvironment;
  readonly outcome: MeteringOutcome;
  readonly httpStatus: number;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly downstreamMs?: number;
  readonly aiProcessingMs?: number;
  readonly totalMs: number;
  readonly occurredAt: string;
  readonly billingBasis: BillingBasis;
  readonly modelCalled: boolean;
  readonly quotaUnverified?: boolean;
  readonly billableRequests: 0 | 1;
}

export const METERING_FINALIZER = Symbol('METERING_FINALIZER');
