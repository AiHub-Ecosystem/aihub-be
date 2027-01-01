import { createCliSpeakingAudioAssetStorage } from '@/cli/clients/storage/speaking-audio-storage';
import {
  DELETION_CEILING,
  SPEAKING_AUDIO_ORPHAN_GRACE_MS,
  type SpeakingAudioAssetStoragePort,
  SpeakingAudioCleanupSource,
  SpeakingAudioCoreStorageAdapter,
  type SpeakingAudioUploadRepositoryPort,
  SpeakingAudioUploadSweep,
} from '@/modules/speaking/public/speaking-audio-upload-sweep';
import { UploadSessionSweep } from '@/modules/uploads/public';

import { runUploadSessionSweepCli } from './upload-session-sweep-cli';

type ClosableUploadRepository = Pick<
  SpeakingAudioUploadRepositoryPort,
  | 'listDurableCleanupCandidates'
  | 'claimDurableCleanupCandidate'
  | 'removeDurableCleanupCandidate'
  | 'stagingCleanupCandidates'
  | 'stagingCleanupDone'
> & {
  close(): Promise<void>;
};

export interface SpeakingAudioUploadSweepCliInput {
  readonly databaseUrl: string;
  readonly dryRun: boolean;
  readonly repository?: ClosableUploadRepository;
  readonly storage?:
    | (SpeakingAudioAssetStoragePort & { close(): Promise<void> })
    | undefined;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
  readonly clockSource?: 'process' | 'database';
}

async function openRepository(
  input: SpeakingAudioUploadSweepCliInput,
): Promise<ClosableUploadRepository> {
  if (input.repository !== undefined) {
    return input.repository;
  }
  const { createOperatorSpeakingAudioClient } = await import(
    '@/cli/clients/operator/operator-speaking-audio-client'
  );
  return createOperatorSpeakingAudioClient(input.databaseUrl);
}

/** Prints only counts; object keys and End-User IDs never enter operator output. */
export async function runSpeakingAudioUploadSweepCommand(
  input: SpeakingAudioUploadSweepCliInput,
): Promise<Awaited<ReturnType<SpeakingAudioUploadSweep['run']>>> {
  const repository = await openRepository(input);
  const storage = input.storage ?? createCliSpeakingAudioAssetStorage();
  const sweep = new SpeakingAudioUploadSweep(
    new UploadSessionSweep(
      new SpeakingAudioCleanupSource(repository),
      new SpeakingAudioCoreStorageAdapter(storage),
      { orphanGraceMs: SPEAKING_AUDIO_ORPHAN_GRACE_MS },
      DELETION_CEILING,
      2,
    ),
    { repository, storage },
  );
  return runUploadSessionSweepCli({
    repository,
    storage,
    sweep,
    options: input,
  });
}
