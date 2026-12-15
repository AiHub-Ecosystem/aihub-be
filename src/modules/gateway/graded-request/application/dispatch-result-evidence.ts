import type { MeteringGatheredEvidence } from '@/modules/metering/public/metering-evidence';
import type {
  MeteringModel,
  MeteringUsage,
} from '@/modules/metering/public/metering-finalizer';

export interface DispatchResultEvidenceSource {
  readonly downstreamMs: number;
  readonly usage?: MeteringUsage;
  readonly models?: readonly MeteringModel[];
  readonly aiProcessingMs?: number;
  readonly idempotentReplay?: boolean;
}

export type DispatchResultEvidence = MeteringGatheredEvidence & {
  readonly downstreamMs: number;
};

/**
 * The metering evidence one dispatch result carries. Built the moment the
 * result is available — before idempotency persistence — so a result that
 * cannot be stored is still recorded as work the provider ran (#498).
 */
export function dispatchResultEvidence(
  result: DispatchResultEvidenceSource,
): DispatchResultEvidence {
  return {
    downstreamMs: Math.max(0, Math.round(result.downstreamMs)),
    ...(result.usage === undefined ? {} : { usage: result.usage }),
    ...(result.models === undefined ? {} : { models: result.models }),
    ...(result.aiProcessingMs === undefined
      ? {}
      : { aiProcessingMs: result.aiProcessingMs }),
    ...(result.idempotentReplay === undefined
      ? {}
      : { idempotentReplay: result.idempotentReplay }),
    modelCalled: true,
  };
}
