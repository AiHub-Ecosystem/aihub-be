import type { OperationId } from '@/catalog/operations/operation-id';
import { isRecord } from '@/common/is-record';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import type {
  MeteringFinalizeInput,
  MeteringModel,
  MeteringOutcome,
  MeteringStatus,
  MeteringUsage,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';

export interface GradedRequestTiming {
  readonly identityMode: 'declared_id' | 'signed_assertion' | 'unknown';
  readonly retryBudget: 'keyed_writing' | 'none';
  completionStartedAt?: number;
  completionMs?: number;
}

/** How a request ended: the facts its Metering record is written with. */
export interface MeteringCompletion {
  readonly requestId: string;
  readonly outcome: MeteringOutcome;
  readonly httpStatus: number;
  readonly errorCode?: string;
  readonly totalMs: number;
}

/**
 * What one authenticated request has gathered so far on its way to becoming a
 * Metering record (ADR-0061). The first four fields are the record's required
 * shape, supplied by the guard that authenticated the request; everything
 * below them is evidence gathered later, and none of it is required.
 *
 * This lives on the request, beside the identity, actor, and concurrency
 * fields the gateway already attaches there, so no module-level store is
 * shared between unrelated modules.
 */
export interface MeteringEvidence {
  readonly operation: OperationId;
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly environment: AihubEnvironment;
  actorId?: string;
  downstreamMs?: number;
  aiProcessingMs?: number;
  /**
   * The status the Metering record was finally written with, stamped by the
   * finalizer after every mutation it may apply.
   *
   * It lives on the evidence rather than being recomputed by a reader,
   * because the record's status is not decided in one place: the finalizer can
   * still overwrite `missing_usage` with `quota_unverified` when the quota
   * counter rejects. A reader that recomputed the status would report the
   * intent rather than the persisted truth â€” the same distinction ADR-0026
   * draws when it says the completeness report trusts the finalized status
   * instead of recomputing token validity.
   */
  meteringStatus?: MeteringStatus;
  /** The total time the Metering record was written with; also the one the Request Completion Event reports. */
  totalMs?: number;
  usage?: MeteringUsage;
  models?: readonly MeteringModel[];
  idempotentReplay?: boolean;
  modelCalled?: boolean;
  quotaTracked?: boolean;
  quotaUnverified?: boolean;
  gradedRequestTiming?: GradedRequestTiming;
  /**
   * The client connection closed before the reply finished sending, as
   * observed by the abort hook (ADR-0258). Set whenever the hook fires, even
   * before billing, because the main Writing case disconnects mid-grading
   * and is only billed afterwards.
   */
  connectionAborted?: boolean;
  /**
   * Whether the Metering record was written billable, stamped by the
   * finalizer beside `meteringStatus`: the record's billable count is
   * decided in the finalizer (mode, outcome, replay), so a later reader
   * cannot recompute it from the evidence alone.
   */
  billed?: boolean;
  /**
   * An Undelivered response insert was already attempted for this request,
   * so the finalize-time and post-finalize triggers cannot write two rows.
   */
  undeliveredRecorded?: boolean;
  /**
   * The first completion of this request. It decides the record: a later
   * completion only retries its write, so an error raised after a successful
   * grading cannot take the place of the charge (#945).
   */
  completion?: MeteringCompletion;
  /** The write in flight, so two callers cannot write one request at once. */
  completing?: Promise<void>;
  /**
   * Whether the usage row is confirmed durable. A failed or timed-out write
   * leaves this false, and the record can still be written (#945).
   */
  settled: boolean;
}

/**
 * What a later writer may add. The required shape is not in here, so no writer
 * after the authenticating guard can change which request it belongs to.
 */
export type MeteringGatheredEvidence = Omit<
  MeteringEvidence,
  | 'operation'
  | 'organizationId'
  | 'apiKeyId'
  | 'environment'
  | 'settled'
  // Owned by the completion path alone.
  | 'completion'
  | 'completing'
  // The finalizer alone decides the record's status, so no gathered writer can
  // claim to know it. The finalizer stamps it directly on the evidence.
  | 'meteringStatus'
  // Same for whether the record bills and whether an Undelivered response was
  // already recorded: both are stamped by the recording paths directly.
  | 'billed'
  | 'undeliveredRecorded'
>;

export function getMeteringEvidence(
  request: unknown,
): MeteringEvidence | undefined {
  if (!isRecord(request)) return undefined;
  // The writer is the only producer of this key; readers only read it back.
  return request['aihubMetering'] as MeteringEvidence | undefined;
}

/**
 * The authenticating guard opens the evidence, because it is the only writer
 * that knows the required shape.
 */
export function openMeteringEvidence(
  request: { aihubMetering?: MeteringEvidence },
  identity: {
    readonly operation: OperationId;
    readonly organizationId: string;
    readonly apiKeyId: string;
    readonly environment: AihubEnvironment;
  },
): void {
  request.aihubMetering ??= { ...identity, settled: false };
}

/**
 * Every later writer adds what it knows and touches nothing else. A later
 * writer that names an operation must name the same one, so the operation is
 * not spreadable and the guard's answer stays the one that was routed on.
 */
export function addMeteringEvidence(
  request: { aihubMetering?: MeteringEvidence },
  evidence: Partial<MeteringGatheredEvidence>,
): void {
  const existing = request.aihubMetering;
  if (existing === undefined) {
    return;
  }

  for (const [key, value] of Object.entries(evidence) as [string, unknown][]) {
    if (value !== undefined) {
      Object.assign(existing, { [key]: value });
    }
  }
}

/** The reported telemetry a Metering record takes from request evidence. */
export function telemetryFromEvidence(
  evidence: MeteringEvidence,
): Pick<
  MeteringFinalizeInput,
  'usage' | 'models' | 'downstreamMs' | 'aiProcessingMs'
> {
  return {
    ...(evidence.usage === undefined ? {} : { usage: evidence.usage }),
    ...(evidence.models === undefined ? {} : { models: evidence.models }),
    ...(evidence.downstreamMs === undefined
      ? {}
      : { downstreamMs: evidence.downstreamMs }),
    ...(evidence.aiProcessingMs === undefined
      ? {}
      : { aiProcessingMs: evidence.aiProcessingMs }),
  };
}

/** The finalizer input fields a Metering record takes from request evidence. */
export type MeteringEvidenceAttribution = Pick<
  MeteringFinalizeInput,
  | 'organizationId'
  | 'apiKeyId'
  | 'actorId'
  | 'operation'
  | 'environment'
  | 'quotaTracked'
  | 'quotaUnverified'
>;

/**
 * The one assembler of those fields, so the response record and the
 * background-completion record cannot disagree on which request they belong
 * to. A field the evidence never gathered stays absent.
 */
export function attributionFromEvidence(
  evidence: MeteringEvidence,
): MeteringEvidenceAttribution {
  return {
    organizationId: evidence.organizationId,
    apiKeyId: evidence.apiKeyId,
    operation: evidence.operation,
    environment: evidence.environment,
    ...(evidence.actorId === undefined ? {} : { actorId: evidence.actorId }),
    ...(evidence.quotaTracked === undefined
      ? {}
      : { quotaTracked: evidence.quotaTracked }),
    ...(evidence.quotaUnverified === undefined
      ? {}
      : { quotaUnverified: evidence.quotaUnverified }),
  };
}
