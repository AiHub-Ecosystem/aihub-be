import { createCliAvatarStorage } from '@/cli/clients/storage/avatar-storage';
import {
  AvatarOrphanSweep,
  type AvatarRepositoryPort,
  type AvatarStoragePort,
  type AvatarSweepSummary,
} from '@/modules/avatar/public/avatar-sweep';

import { runOperatorCommand } from '@/cli/shared/operator-command-context';

export interface AvatarSweepCliInput {
  readonly databaseUrl: string;
  readonly dryRun: boolean;
  readonly repository?: AvatarRepositoryPort & { close(): Promise<void> };
  readonly storage?:
    | (AvatarStoragePort & { close(): Promise<void> })
    | undefined;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
  readonly clockSource?: 'process' | 'database';
  readonly runtimeScope?: 'production' | 'sandbox';
}

export async function openAvatarOperatorRepository(
  databaseUrl: string,
): Promise<AvatarRepositoryPort & { close(): Promise<void> }> {
  const { createOperatorAvatarClient } = await import(
    '@/cli/clients/operator/operator-avatar-client'
  );
  return createOperatorAvatarClient(databaseUrl);
}

async function openRepository(
  input: AvatarSweepCliInput,
): Promise<AvatarRepositoryPort & { close(): Promise<void> }> {
  return input.repository ?? openAvatarOperatorRepository(input.databaseUrl);
}

/**
 * Deletes Avatar objects that no record names once they are old enough
 * (ADR-0068). It prints one JSON line of counts and never an object key, and a
 * database or storage that is not configured fails the run before anything is
 * deleted. Run it once per deployment, like `usage:prune`.
 */
export async function runAvatarSweepCommand(
  input: AvatarSweepCliInput,
): Promise<AvatarSweepSummary> {
  const emit = input.emit ?? console.log;
  const repository = await openRepository(input);
  const storage = input.storage ?? createCliAvatarStorage();
  const sweep = new AvatarOrphanSweep(repository, storage);

  const { result } = await runOperatorCommand(
    repository,
    input.now,
    async ({ occurredAt }) =>
      sweep.run({ dryRun: input.dryRun, now: occurredAt }),
    storage,
  );

  emit(
    JSON.stringify({
      ...result,
      cutoff_source: input.clockSource ?? 'process',
      runtime_scope: input.runtimeScope ?? 'production',
    }),
  );
  return result;
}
