import { isOperationId } from '@/catalog/operations/operation-id';
import { isUsableCount } from '@/common/counts/is-usable-count';
import { isRecord } from '@/common/is-record';
import { isAihubEnvironment } from '@/common/request-context/aihub-environment';
import { backgroundCompletionRequestId } from '@/modules/metering/usage-recording/application/background-completion-billing';
import type {
  MeteringEvidence,
  MeteringEvidenceAttribution,
} from '@/modules/metering/usage-recording/application/metering-evidence';
import {
  normalizeMeteringModels,
  normalizeMeteringTelemetry,
} from '@/modules/metering/usage-recording/application/metering.telemetry';
import type {
  BillingBasis,
  MeteringFinalizeInput,
  MeteringModel,
  MeteringOutcome,
  MeteringUsage,
  StoredMeteringEvidence,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';

export interface StoreMeteringEvidenceInput {
  readonly attribution: MeteringEvidenceAttribution;
  /** The record id the row is written under: original, `<id>:background`, or job id. */
  readonly requestId: string;
  readonly billingBasis: BillingBasis;
  readonly outcome?: MeteringOutcome;
  readonly httpStatus?: number;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly downstreamMs?: number;
  readonly aiProcessingMs?: number;
  readonly totalMs: number;
  readonly occurredAt: Date;
  readonly modelCalled?: boolean;
  readonly quotaUnverified?: boolean;
  /** 1 only when the caller can read the stored result (ADR-0257). */
  readonly billableRequests: 0 | 1;
}

function nonNegativeInteger(value: number | undefined): number | undefined {
  return isUsableCount(value) ? value : undefined;
}

/**
 * Snapshots one completed dispatch into the evidence stored with its result.
 * Telemetry goes through the same normalizer the finalizer applies, so the
 * recovered row carries exactly what the lost row would have carried.
 */
export function storedMeteringEvidence(
  input: StoreMeteringEvidenceInput,
): StoredMeteringEvidence {
  const telemetry = normalizeMeteringTelemetry({
    ...(input.usage === undefined ? {} : { usage: input.usage }),
    ...(input.models === undefined ? {} : { models: input.models }),
    ...(input.aiProcessingMs === undefined
      ? {}
      : { aiProcessingMs: input.aiProcessingMs }),
  });
  const downstreamMs = nonNegativeInteger(input.downstreamMs);
  return {
    requestId: input.requestId,
    organizationId: input.attribution.organizationId,
    apiKeyId: input.attribution.apiKeyId,
    operation: input.attribution.operation,
    environment: input.attribution.environment,
    ...(input.attribution.actorId === undefined
      ? {}
      : { actorId: input.attribution.actorId }),
    ...(input.quotaUnverified === undefined
      ? {}
      : { quotaUnverified: input.quotaUnverified }),
    outcome: input.outcome ?? 'success',
    httpStatus: input.httpStatus ?? 200,
    ...(telemetry.usage === undefined ? {} : { usage: telemetry.usage }),
    ...(telemetry.models === undefined ? {} : { models: telemetry.models }),
    ...(downstreamMs === undefined ? {} : { downstreamMs }),
    ...(telemetry.aiProcessingMs === undefined
      ? {}
      : { aiProcessingMs: telemetry.aiProcessingMs }),
    totalMs: nonNegativeInteger(input.totalMs) ?? 0,
    occurredAt: input.occurredAt.toISOString(),
    billingBasis: input.billingBasis,
    modelCalled: input.modelCalled ?? true,
    billableRequests: input.billableRequests,
  };
}

/** The dispatch telemetry of one completed result, as the storing write sees it. */
export interface MeteringResultSnapshot {
  readonly completion: 'foreground' | 'background_completion';
  readonly completedAt: Date;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly downstreamMs?: number;
  readonly aiProcessingMs?: number;
}

/**
 * The provider a request-serving caller hands to the result-storing write:
 * each completion snapshots the request's gathered evidence plus the
 * dispatch telemetry of the result being stored, keyed by the original
 * request ID foreground or `<id>:background` after a `504` (ADR-0257).
 */
export function storeMeteringEvidenceForRequest(input: {
  readonly evidence: MeteringEvidence;
  readonly requestId: string;
  readonly receivedAt: Date;
}): (snapshot: MeteringResultSnapshot) => StoredMeteringEvidence {
  const { evidence, requestId, receivedAt } = input;
  return (snapshot) =>
    storedMeteringEvidence({
      attribution: {
        organizationId: evidence.organizationId,
        apiKeyId: evidence.apiKeyId,
        operation: evidence.operation,
        environment: evidence.environment,
        ...(evidence.actorId === undefined
          ? {}
          : { actorId: evidence.actorId }),
      },
      requestId:
        snapshot.completion === 'background_completion'
          ? backgroundCompletionRequestId(requestId)
          : requestId,
      billingBasis:
        snapshot.completion === 'background_completion'
          ? 'background_completion'
          : 'response',
      ...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
      ...(snapshot.models === undefined ? {} : { models: snapshot.models }),
      ...(snapshot.downstreamMs === undefined
        ? {}
        : { downstreamMs: snapshot.downstreamMs }),
      ...(snapshot.aiProcessingMs === undefined
        ? {}
        : { aiProcessingMs: snapshot.aiProcessingMs }),
      totalMs: Math.max(
        0,
        snapshot.completedAt.getTime() - receivedAt.getTime(),
      ),
      occurredAt: snapshot.completedAt,
      ...(evidence.quotaUnverified === undefined
        ? {}
        : { quotaUnverified: evidence.quotaUnverified }),
      billableRequests: 1,
    });
}

const OUTCOMES: readonly MeteringOutcome[] = [
  'success',
  'client_error',
  'downstream_error',
  'internal_error',
];

function isMeteringOutcome(value: unknown): value is MeteringOutcome {
  return (
    typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value)
  );
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function parsedUsage(value: unknown): MeteringUsage | undefined {
  if (!isRecord(value)) return undefined;
  return normalizeMeteringTelemetry({
    usage: {
      ...(typeof value['inputTokens'] === 'number'
        ? { inputTokens: value['inputTokens'] }
        : {}),
      ...(typeof value['outputTokens'] === 'number'
        ? { outputTokens: value['outputTokens'] }
        : {}),
      ...(typeof value['totalTokens'] === 'number'
        ? { totalTokens: value['totalTokens'] }
        : {}),
    },
  }).usage;
}

/**
 * Reads evidence back from the stored JSON column. Anything malformed is
 * not evidence the sweep may bill from, so the candidate is skipped rather
 * than guessed at.
 */
export function parseStoredMeteringEvidence(
  value: unknown,
): StoredMeteringEvidence | undefined {
  if (!isRecord(value)) return undefined;
  const requestId = nonEmptyText(value['requestId']);
  const organizationId = nonEmptyText(value['organizationId']);
  const apiKeyId = nonEmptyText(value['apiKeyId']);
  const environment = value['environment'];
  const operationValue = value['operation'];
  const outcomeValue = value['outcome'];
  const billingBasisValue = value['billingBasis'];
  const occurredAtValue = value['occurredAt'];
  const occurredAt =
    typeof occurredAtValue === 'string' ? new Date(occurredAtValue) : undefined;
  if (
    requestId === undefined ||
    organizationId === undefined ||
    apiKeyId === undefined ||
    !isAihubEnvironment(environment) ||
    typeof operationValue !== 'string' ||
    !isOperationId(operationValue) ||
    !isMeteringOutcome(outcomeValue) ||
    (billingBasisValue !== 'response' &&
      billingBasisValue !== 'background_completion') ||
    occurredAt === undefined ||
    Number.isNaN(occurredAt.getTime()) ||
    !isUsableCount(value['totalMs']) ||
    !isUsableCount(value['httpStatus']) ||
    (value['billableRequests'] !== 0 && value['billableRequests'] !== 1)
  ) {
    return undefined;
  }
  const usage = parsedUsage(value['usage']);
  const models = normalizeMeteringModels(value['models']);
  const downstreamMs = nonNegativeInteger(
    typeof value['downstreamMs'] === 'number'
      ? value['downstreamMs']
      : undefined,
  );
  const aiProcessingMs = nonNegativeInteger(
    typeof value['aiProcessingMs'] === 'number'
      ? value['aiProcessingMs']
      : undefined,
  );
  const actorId = nonEmptyText(value['actorId']);
  return {
    requestId,
    organizationId,
    apiKeyId,
    operation: operationValue,
    environment,
    outcome: outcomeValue,
    httpStatus: value['httpStatus'],
    billingBasis: billingBasisValue,
    totalMs: value['totalMs'],
    occurredAt: occurredAt.toISOString(),
    modelCalled: value['modelCalled'] === true,
    billableRequests: value['billableRequests'],
    ...(actorId === undefined ? {} : { actorId }),
    ...(usage === undefined ? {} : { usage }),
    ...(models === undefined ? {} : { models }),
    ...(downstreamMs === undefined ? {} : { downstreamMs }),
    ...(aiProcessingMs === undefined ? {} : { aiProcessingMs }),
    ...(value['quotaUnverified'] === true ? { quotaUnverified: true } : {}),
  };
}

/** The finalizer input the stored evidence rebuilds; the sweep overrides billableRequests and stamps recoveredAt on the built record. */
export function finalizeInputFromStoredMeteringEvidence(
  evidence: StoredMeteringEvidence,
): MeteringFinalizeInput {
  const optional: {
    -readonly [K in keyof MeteringFinalizeInput]?: MeteringFinalizeInput[K];
  } = {};
  if (evidence.quotaUnverified !== undefined) {
    optional.quotaUnverified = evidence.quotaUnverified;
  }
  if (evidence.aiProcessingMs !== undefined) {
    optional.aiProcessingMs = evidence.aiProcessingMs;
  }
  if (evidence.downstreamMs !== undefined) {
    optional.downstreamMs = evidence.downstreamMs;
  }
  if (evidence.models !== undefined) {
    optional.models = evidence.models;
  }
  if (evidence.usage !== undefined) {
    optional.usage = evidence.usage;
  }
  if (evidence.actorId !== undefined) {
    optional.actorId = evidence.actorId;
  }
  return {
    requestId: evidence.requestId,
    organizationId: evidence.organizationId,
    apiKeyId: evidence.apiKeyId,
    operation: evidence.operation,
    environment: evidence.environment,
    outcome: evidence.outcome,
    httpStatus: evidence.httpStatus,
    billingBasis: evidence.billingBasis,
    totalMs: evidence.totalMs,
    occurredAt: new Date(evidence.occurredAt),
    modelCalled: evidence.modelCalled,
    ...optional,
  };
}
