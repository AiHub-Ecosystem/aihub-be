import type {
  SpeakingAudioCleanupCandidate,
  SpeakingAudioUploadRepositoryPort,
} from '@/modules/speaking/audio/application/speaking-audio-upload.port';
import type { SpeakingAudioUploadIntent } from '@/modules/speaking/audio/domain/speaking-audio-asset';

export type SpeakingDurableCleanupMethods = Pick<
  SpeakingAudioUploadRepositoryPort,
  | 'listDurableCleanupCandidates'
  | 'claimDurableCleanupCandidate'
  | 'removeDurableCleanupCandidate'
>;

/** Durable cleanup methods for fakes whose specs never run a sweep. */
export const unusedDurableCleanup: SpeakingDurableCleanupMethods = {
  listDurableCleanupCandidates: async () => [],
  claimDurableCleanupCandidate: async () => false,
  removeDurableCleanupCandidate: async () => false,
};

export function speakingIntentCleanupCandidate(
  row: SpeakingAudioUploadIntent,
): SpeakingAudioCleanupCandidate {
  return {
    kind: 'intent',
    candidateId: row.assetId,
    assetId: row.assetId,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: row.environment,
    objectKey: row.objectKey,
    contentType: row.contentType,
    byteSize: row.byteSize,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    status: row.status,
  };
}

/**
 * Stateful durable sweep fake: 60 s claim leases are explicit and only expire
 * through advanceTime(), and removal requires a matching live claim.
 */
export class InMemorySpeakingCleanup implements SpeakingDurableCleanupMethods {
  rows: readonly SpeakingAudioCleanupCandidate[];
  private readonly claims = new Map<
    string,
    { readonly claimId: string; readonly expiresAtMs: number }
  >();
  private nowMs = Date.UTC(2026, 9, 3);

  constructor(rows: readonly SpeakingAudioCleanupCandidate[]) {
    this.rows = [...rows];
  }

  advanceTime(ms: number): void {
    this.nowMs += ms;
  }

  readonly listDurableCleanupCandidates: SpeakingDurableCleanupMethods['listDurableCleanupCandidates'] =
    async (input) =>
      this.rows
        .filter(
          (row) =>
            this.matchesLifecycle(row, input.expiredBefore) &&
            !this.hasLiveClaim(row.candidateId),
        )
        .filter((row) => {
          const after = input.after;
          if (after === undefined) return true;
          return (
            row.createdAt.getTime() > after.createdAt.getTime() ||
            (row.createdAt.getTime() === after.createdAt.getTime() &&
              row.candidateId > after.assetId)
          );
        })
        .sort(
          (left, right) =>
            left.createdAt.getTime() - right.createdAt.getTime() ||
            left.candidateId.localeCompare(right.candidateId),
        )
        .slice(0, input.limit);

  readonly claimDurableCleanupCandidate: SpeakingDurableCleanupMethods['claimDurableCleanupCandidate'] =
    async (input) => {
      const row = this.findRow(input.candidate.candidateId);
      if (
        row === undefined ||
        !this.matchesLifecycle(row, input.orphanBefore) ||
        this.hasLiveClaim(input.candidate.candidateId)
      ) {
        return false;
      }
      this.claims.set(input.candidate.candidateId, {
        claimId: input.claimId,
        expiresAtMs: this.nowMs + input.leaseMs,
      });
      return true;
    };

  readonly removeDurableCleanupCandidate: SpeakingDurableCleanupMethods['removeDurableCleanupCandidate'] =
    async (input) => {
      const row = this.findRow(input.candidate.candidateId);
      const claim = this.claims.get(input.candidate.candidateId);
      if (
        row === undefined ||
        claim?.claimId !== input.claimId ||
        claim.expiresAtMs <= this.nowMs ||
        !this.matchesLifecycle(row, input.expiredBefore)
      ) {
        return false;
      }
      this.rows = this.rows.filter(
        (candidate) => candidate.candidateId !== input.candidate.candidateId,
      );
      this.claims.delete(input.candidate.candidateId);
      return true;
    };

  private findRow(
    candidateId: string,
  ): SpeakingAudioCleanupCandidate | undefined {
    return this.rows.find((candidate) => candidate.candidateId === candidateId);
  }

  private hasLiveClaim(candidateId: string): boolean {
    const claim = this.claims.get(candidateId);
    return claim !== undefined && claim.expiresAtMs > this.nowMs;
  }

  private matchesLifecycle(
    row: SpeakingAudioCleanupCandidate,
    expiredBefore: Date,
  ): boolean {
    return (
      row.status === 'rejected' ||
      (row.status === 'open' &&
        row.expiresAt.getTime() <= expiredBefore.getTime())
    );
  }
}
