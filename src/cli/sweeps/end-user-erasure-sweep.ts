import {
  type EndUserErasureStore,
  type ErasureEnvironment,
  RunEndUserErasureSweep,
  endUserErasureStepExecutors,
} from '@/modules/privacy/public/end-user-erasure-fence';

export interface EndUserErasureSweepCliInput {
  readonly environment: ErasureEnvironment;
  readonly worker: string;
  readonly limit?: number;
  readonly store: EndUserErasureStore;
  readonly steps: Parameters<typeof endUserErasureStepExecutors>[0];
  readonly emit?: (line: string) => void;
}

/** One environment's sweep. The Operator client composes the real stores. */
export async function runEndUserErasureSweepCommand(
  input: EndUserErasureSweepCliInput,
): Promise<{ readonly claimed: number; readonly recorded: number }> {
  const result = await new RunEndUserErasureSweep(
    input.store,
    endUserErasureStepExecutors(input.steps),
  ).run(input.environment, input.worker, input.limit ?? 20);
  (input.emit ?? console.log)(JSON.stringify(result));
  return result;
}
