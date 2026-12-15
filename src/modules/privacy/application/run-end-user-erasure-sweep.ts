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
      if (execute === undefined) continue;
      const outcome = await execute(claim).catch(
        (): StepOutcome => ({
          kind: 'unresolved',
          errorCode: 'database_unavailable',
        }),
      );
      if (await this.store.record(claim, outcome)) recorded += 1;
    }
    return { claimed: claims.length, recorded };
  }
}
