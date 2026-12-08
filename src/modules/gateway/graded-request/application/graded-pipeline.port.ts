import type { OperationId } from '@/catalog/operations/operation-id';
import { isRecord } from '@/common/is-record';
import type { RateLimitStanding } from '@/modules/gateway/admission/application/rate-limiter.port';
import type {
  DispatchResult,
  RequestFor,
  ResponseFor,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import type {
  MeteringEvidence,
  MeteringGatheredEvidence,
} from '@/modules/metering/public/metering-evidence';

/**
 * The identity shapes the graded pipeline consumes. Identity satisfies them
 * structurally; Gateway declares them so the type edge stays one-way (#2056).
 */
export interface AuthenticatedApiKey {
  readonly organizationId: string;
  readonly apiKeyId: string;
  readonly environment: string;
  readonly scopes: readonly string[];
  readonly rateLimitRpm: number;
  readonly maxConcurrent: number;
  readonly monthlyRequestQuota: number | null;
  readonly hardStopOnQuota: boolean;
  readonly allowedEnvironments: readonly string[];
}

export interface ResolvedUserIdentity {
  readonly userId: string;
  readonly organizationId: string;
  readonly scopes: readonly string[];
  readonly mode: 'declared_id' | 'signed_assertion';
}

/** Request-scoped effects supplied by the presentation boundary. */
export interface GradedPipelineMetering {
  readonly evidence: MeteringEvidence | undefined;
  setDimensions(dimensions: {
    readonly operation: OperationId;
    readonly identityMode: 'declared_id' | 'signed_assertion' | 'unknown';
    readonly retryBudget: 'keyed_writing' | 'none';
  }): void;
  addEvidence(evidence: Partial<MeteringGatheredEvidence>): void;
  markCompletionStarted(): void;
  markCompletionSettled(): void;
}

export interface GradedPipelineContext<K extends OperationId> {
  readonly requestId: string;
  readonly receivedAt: Date;
  readonly signal: AbortSignal;
  readonly dispose: () => void;
  readonly operation: K;
  readonly authenticated: AuthenticatedApiKey;
  readonly identity: ResolvedUserIdentity;
  /** The raw header is resolved only after admission, matching the public error order. */
  readonly idempotencyKey?: string;
  readonly metering: GradedPipelineMetering;
  readonly onRateLimitStanding?: (
    standing: RateLimitStanding | undefined,
  ) => void;
  readonly markAdmission: () => void;
  readonly onDispatchResult?: (
    result: DispatchResult<ResponseFor<K>>,
  ) => void | Promise<void>;
  readonly prepareInput: (
    signal: AbortSignal,
  ) =>
    | PreparedGradedInput<RequestFor<K>>
    | Promise<PreparedGradedInput<RequestFor<K>>>;
}

export interface PreparedGradedInput<TInput> {
  readonly input: TInput;
  readonly release?: () => void;
}

export const GRADED_PIPELINE_COMPLETION = Symbol('GRADED_PIPELINE_COMPLETION');
export type GradedPipelineCompletion = () => Promise<void>;

export type GradedPipelineDispatchResult<T> = DispatchResult<T> & {
  readonly [GRADED_PIPELINE_COMPLETION]?: GradedPipelineCompletion;
};

export interface GradedPipelineEnginePort {
  execute<K extends OperationId>(
    context: GradedPipelineContext<K>,
  ): Promise<GradedPipelineDispatchResult<ResponseFor<K>>>;
}

/** The response boundary signals completion after it has finalized metering. */
export async function completeGradedPipelineResponse(
  value: unknown,
): Promise<void> {
  if (!isRecord(value)) return;
  const completion: unknown = Object.getOwnPropertyDescriptor(
    value,
    GRADED_PIPELINE_COMPLETION,
  )?.value;
  if (typeof completion === 'function') {
    await (completion as GradedPipelineCompletion)();
  }
}

export const GRADED_PIPELINE_ENGINE = Symbol('GRADED_PIPELINE_ENGINE');
