import type { OperationId } from '@/catalog/operations/operation-id';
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
 * for a grading AIHUB finished after it had already answered `504`; the
 * `504` record itself stays a `response` and stays non-billable.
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
  readonly environment: string;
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
   * Called with the status the record was finally written with, after every
   * mutation the finalizer applies.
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

export interface MeteringFinalizerPort {
  finalize(input: MeteringFinalizeInput): Promise<void>;
  /**
   * Records an Undelivered response detected after the Metering record was
   * already written (the client left while the reply was being sent).
   * A failed insert counts a metric and is treated as delivered, so this
   * never rejects into the request path.
   */
  recordUndeliveredResponse(input: UndeliveredResponseRecord): Promise<void>;
}

export const METERING_FINALIZER = Symbol('METERING_FINALIZER');
