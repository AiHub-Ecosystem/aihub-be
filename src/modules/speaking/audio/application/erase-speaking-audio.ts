import { storageUnavailable } from '@/common/errors/upload-errors';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import {
  SPEAKING_AUDIO_UPLOAD_URL_TTL_MS,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioErasureCandidate,
  SpeakingAudioErasureRepositoryPort,
} from './speaking-audio-upload.port';

export interface SpeakingAudioErasureResult {
  readonly erased: number;
  /**
   * Rows the subject still has after this call: a live upload URL or
   * publication lease keeps them, or they lie beyond its limit.
   */
  readonly pending: number;
}

export class EraseSpeakingAudio {
  constructor(
    private readonly repository: SpeakingAudioErasureRepositoryPort,
    private readonly storage: Pick<
      SpeakingAudioAssetStoragePort,
      'deleteObject'
    >,
    private readonly clock: () => Promise<Date>,
  ) {}

  async execute(
    subject: ErasureSubject,
    limit: number,
  ): Promise<SpeakingAudioErasureResult> {
    const now = await this.clock();
    let erased = 0;
    for (const candidate of await this.repository.erasureCandidates(
      subject,
      limit,
    )) {
      if (isPending(candidate, now) || !(await this.deleteObject(candidate))) {
        continue;
      }
      if (await this.repository.removeErasedAudio(candidate, now)) erased += 1;
    }
    return { erased, pending: await this.repository.countByEndUser(subject) };
  }

  private async deleteObject(
    candidate: SpeakingAudioErasureCandidate,
  ): Promise<boolean> {
    try {
      await this.storage.deleteObject({
        environment: candidate.environment,
        objectKey: candidate.objectKey,
      });
      if (candidate.kind === 'asset' && candidate.stagingCleanupPending) {
        await this.storage.deleteObject({
          environment: candidate.environment,
          objectKey: speakingAudioStagingObjectKey(
            candidate.organizationId,
            candidate.assetId,
          ),
        });
      }
      return true;
    } catch (error) {
      // A storage outage is not a pending upload: surface it so the step
      // records an unavailable store instead of looping as progress.
      throw storageUnavailable(
        'SPEAKING_AUDIO_STORAGE_UNAVAILABLE',
        'Speaking audio storage is unavailable',
        error,
      );
    }
  }
}

// The last upload URL lives five minutes past the intent; the publication
// lease has its own deadline. An accepted asset has no writer left.
function isPending(
  candidate: SpeakingAudioErasureCandidate,
  now: Date,
): boolean {
  if (candidate.kind === 'asset') return false;
  const uploadUrlCloses =
    candidate.expiresAt.getTime() + SPEAKING_AUDIO_UPLOAD_URL_TTL_MS;
  return (
    (candidate.status === 'open' && uploadUrlCloses > now.getTime()) ||
    (candidate.publicationLeaseExpiresAt?.getTime() ?? 0) > now.getTime()
  );
}
