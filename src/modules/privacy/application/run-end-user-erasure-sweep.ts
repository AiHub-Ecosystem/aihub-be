import { AppError } from '@/common/errors/app-error';
import type { ErasureEnvironment } from '@/modules/privacy/domain/end-user-erasure-steps';

import type {
  EndUserErasureStepExecutors,
  EndUserErasureSweepStore,
} from './end-user-erasure-step-executors';
import type { StepOutcome } from './end-user-erasure.port';

export interface EndUserErasureSweepResult {
  readonly claimed: number;
  readonly recorded: number;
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
    for (const claim of claims) {
      const execute = this.executors[claim.stepName];
      // The mapped union type makes this unreachable; the guard satisfies
      // noUncheckedIndexedAccess without leaving a claimed step running.
      if (execute === undefined) {
        await this.store.record(claim, {
          kind: 'action_required',
          errorCode: 'no_executor',
        });
        continue;
      }
      const outcome = await execute(claim).catch(
        (error: unknown): StepOutcome => ({
          kind: 'unresolved',
          errorCode: failureCode(error),
        }),
      );
      if (await this.store.record(claim, outcome)) recorded += 1;
    }
    return { claimed: claims.length, recorded };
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
