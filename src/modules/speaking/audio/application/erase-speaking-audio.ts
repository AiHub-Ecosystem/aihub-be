import { storageUnavailable } from '@/common/errors/upload-errors';
import type { ErasureSubject } from '@/modules/idempotency/application/subject-erasure.port';
import { SPEAKING_AUDIO_UPLOAD_URL_TTL_MS } from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  SpeakingAudioAssetStoragePort,
  SpeakingAudioErasureCandidate,
  SpeakingAudioErasureRepositoryPort,
} from './speaking-audio-upload.port';

export interface SpeakingAudioErasureResult {
  readonly erased: number;
  /** Live upload URLs or publication leases keep these for a later call. */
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
    let pending = 0;
    for (const candidate of await this.repository.erasureCandidates(
      subject,
      limit,
    )) {
      if (isPending(candidate, now) || !(await this.deleteObject(candidate))) {
        pending += 1;
        continue;
      }
      if (await this.repository.removeErasedAudio(candidate, now)) erased += 1;
      else pending += 1;
    }
    return { erased, pending };
  }

  private async deleteObject(
    candidate: SpeakingAudioErasureCandidate,
  ): Promise<boolean> {
    try {
      await this.storage.deleteObject({
        environment: candidate.environment,
        objectKey: candidate.objectKey,
      });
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
