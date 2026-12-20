import { speakingAudioStagingObjectKey } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type { UploadSessionSweep } from '@/modules/uploads/public';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioUploadRepositoryPort,
} from './speaking-audio-upload.port';

const DELETION_CEILING = 2_000;

export interface SpeakingAudioUploadSweepSummary {
  readonly scanned: number;
  readonly eligible: number;
  readonly deleted: number;
  readonly failed: number;
  readonly dryRun: boolean;
  /** The run would have deleted more than one run may; it deleted nothing. */
  readonly ceilingExceeded: boolean;
}

/** Speaking's retention sweep delegates pagination and deletion to the core. */
export class SpeakingAudioUploadSweep {
  constructor(
    private readonly core: UploadSessionSweep,
    private readonly stagingCleanup?: {
      readonly repository: Pick<
        SpeakingAudioUploadRepositoryPort,
        'stagingCleanupCandidates' | 'stagingCleanupDone'
      >;
      readonly storage: Pick<SpeakingAudioAssetStoragePort, 'deleteObject'>;
    },
  ) {}

  async run(input: {
    readonly dryRun: boolean;
    readonly now: Date;
  }): Promise<SpeakingAudioUploadSweepSummary> {
    const summary = await this.core.run(input);
    if (!input.dryRun) await this.retryStagingCleanup();
    return { ...summary, ceilingExceeded: this.core.ceilingExceeded };
  }

  /**
   * Completion records the obligation when the post-accept staging delete
   * fails (#2049). The key is only reconsidered after its grant window, and a
   * missing key is success: the delete is idempotent.
   */
  private async retryStagingCleanup(): Promise<void> {
    const cleanup = this.stagingCleanup;
    if (
      cleanup?.repository.stagingCleanupCandidates === undefined ||
      cleanup.repository.stagingCleanupDone === undefined
    ) {
      return;
    }
    for (;;) {
      const candidates = await cleanup.repository.stagingCleanupCandidates({
        limit: 100,
      });
      for (const candidate of candidates) {
        const stagingKey = speakingAudioStagingObjectKey(
          candidate.organizationId,
          candidate.assetId,
        );
        try {
          await cleanup.storage.deleteObject({
            environment: candidate.environment,
            objectKey: stagingKey,
          });
          await cleanup.repository.stagingCleanupDone(candidate);
        } catch {
          // Leave the durable obligation for the next run.
        }
      }
      if (candidates.length < 100) return;
    }
  }
}

export { DELETION_CEILING };
