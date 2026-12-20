import { AppError } from '@/common/errors/app-error';
import type { ErasureEnvironment } from '@/modules/privacy/domain/end-user-erasure-steps';

import type {
  EndUserErasureStepExecutors,
  EndUserErasureSweepStore,
} from './end-user-erasure-step-executors';
import type { StepOutcome } from './end-user-erasure.port';

export interface EndUserErasureSweepStepResult {
  readonly environment: string;
  readonly stepName: string;
  readonly status: string;
  readonly batch: Record<string, number>;
}

export interface EndUserErasureSweepResult {
  readonly claimed: number;
  readonly recorded: number;
  /** Per-batch counts of every recorded step, or absent when none recorded. */
  readonly batches?: readonly EndUserErasureSweepStepResult[];
}

/** Executes one environment's claimed steps; the repository owns claim fencing. */
export class RunEndUserErasureSweep {
  constructor(
    private readonly store: EndUserErasureSweepStore,
    private readonly executors: EndUserErasureStepExecutors,
  ) {}

  async run(
    environment: ErasureEnvironment,
    worker: string,
    limit: number,
  ): Promise<EndUserErasureSweepResult> {
    const claims = await this.store.claim(environment, worker, limit);
    let recorded = 0;
    const batches: EndUserErasureSweepStepResult[] = [];
    for (const claim of claims) {
      const execute = this.executors[claim.stepName];
      const outcome = await execute(claim).catch(
        (error: unknown): StepOutcome => ({
          kind: 'unresolved',
          errorCode: failureCode(error),
        }),
      );
      if (await this.store.record(claim, outcome)) {
        recorded += 1;
        if (outcome.kind === 'progress' || outcome.kind === 'completed') {
          // Counts only: evidence can also carry codes and timestamps, and
          // the per-batch report must never grow an identifier.
          const batch = Object.fromEntries(
            Object.entries(outcome.evidence).filter(
              (entry): entry is [string, number] =>
                typeof entry[1] === 'number',
            ),
          );
          batches.push({
            environment: claim.environment,
            stepName: claim.stepName,
            status: outcome.kind,
            batch,
          });
        }
      }
    }
    return batches.length === 0
      ? { claimed: claims.length, recorded }
      : { claimed: claims.length, recorded, batches };
  }
}

/** Only a connectivity failure is reported as a database outage. */
function failureCode(error: unknown): string {
  if (
    error instanceof AppError &&
    (error.code === 'DATABASE_UNAVAILABLE' ||
      error.code.endsWith('_STORAGE_UNAVAILABLE'))
  ) {
    return error.code === 'DATABASE_UNAVAILABLE'
      ? 'database_unavailable'
      : 'storage_unavailable';
  }
  return 'step_failed';
}
