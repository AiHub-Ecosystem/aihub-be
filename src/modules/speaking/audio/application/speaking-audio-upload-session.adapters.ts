import { randomUUID } from 'node:crypto';

import { invalidRequest } from '@/common/errors/invalid-request';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { SPEAKING_AUDIO_COMPLETION_DEADLINE_MS } from '@/modules/speaking/audio/application/speaking-audio-completion-timeouts';
import {
  SPEAKING_AUDIO_RETENTION_MS,
  type SpeakingAudioContentType,
  type SpeakingAudioEnvironment,
  speakingAudioStagingObjectKey,
} from '@/modules/speaking/audio/domain/speaking-audio-asset';
import type {
  UploadSessionCleanupRepositoryPort,
  UploadSessionCleanupStoragePort,
  UploadSessionRepositoryPort,
} from '@/modules/uploads/public';

import { decideSpeakingAudioCeiling } from './speaking-audio-org-ceiling.policy';
import {
  type CoreCandidate,
  type CoreIntent,
  type CoreLookup,
  type CoreOwner,
  type CorePublished,
  coreAsset,
  coreIntent,
  speakingCleanupCandidate,
  speakingIntent,
  speakingOwner,
} from './speaking-audio-upload-session-mapping';
import type { SpeakingAudioUploadRepositoryPort } from './speaking-audio-upload.port';

type SpeakingDurableCleanupPort = Pick<
  SpeakingAudioUploadRepositoryPort,
  | 'listDurableCleanupCandidates'
  | 'claimDurableCleanupCandidate'
  | 'removeDurableCleanupCandidate'
>;

export class SpeakingAudioCoreRepositoryAdapter
  implements
    UploadSessionRepositoryPort<
      SpeakingAudioContentType,
      SpeakingAudioEnvironment
    >
{
  constructor(
    private readonly repository: SpeakingAudioUploadRepositoryPort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async createIntent(intent: CoreIntent): Promise<boolean> {
    const decision = await this.repository.createIntentWithinCeiling({
      intent: speakingIntent(intent),
      decide: (holding) => decideSpeakingAudioCeiling(holding, intent.byteSize),
    });
    if (decision.kind === 'refused') {
      recordRejected(
        decision.refusal.code === 'QUOTA_EXCEEDED' ? 'quota' : 'rate_limit',
      );
      throw decision.refusal;
    }
    return true;
  }

  async findUpload(owner: CoreOwner): Promise<CoreLookup> {
    const found = await this.repository.findUpload(speakingOwner(owner));
    if (found.kind === 'missing') return { kind: 'missing' };
    if (found.kind === 'asset')
      return { kind: 'asset', asset: coreAsset(found.asset, false) };
    return { kind: 'intent', intent: coreIntent(found.intent) };
  }

  async rejectIntent(
    owner: CoreOwner,
    _now: Date,
    cleaned = false,
  ): Promise<void> {
    const speaking = speakingOwner(owner);
    const found = await this.repository.findUpload(speaking);
    if (found.kind === 'intent' && found.intent.status === 'open') {
      await this.repository.completeIntent({
        owner: speaking,
        now: this.now,
        prepare: async () => ({ kind: 'refused', refusal: invalidRequest() }),
      });
    }
    if (cleaned) await this.repository.removeRejectedIntent(speaking);
  }

  async claimRefusal(
    owner: CoreOwner,
    reservationId?: string,
  ): Promise<boolean | undefined> {
    return this.repository.claimRefusal?.(speakingOwner(owner), reservationId);
  }

  async beginPublication(input: {
    readonly owner: CoreOwner;
    readonly now: Date;
  }): Promise<
    | {
        readonly kind: 'started';
        readonly reservationId: string;
        readonly publishedKey: string;
      }
    | 'published'
    | 'in_progress'
    | 'missing'
  > {
    const result = await this.repository.beginPublication({
      owner: speakingOwner(input.owner),
      now: input.now,
      reservationTtlMs: SPEAKING_AUDIO_COMPLETION_DEADLINE_MS,
    });
    if (typeof result === 'object') {
      return {
        kind: 'started',
        reservationId: result.reservationId,
        publishedKey: result.objectKey,
      };
    }
    return result;
  }

  async markPublished(input: {
    readonly owner: CoreOwner;
    readonly now: Date;
    readonly publicationStartedAt: Date;
    readonly imageUrl: string;
    readonly reservationId?: string;
  }): Promise<CorePublished | 'revoked' | undefined> {
    if (input.reservationId === undefined) return undefined;
    const result = await this.repository.finalizePublication({
      owner: speakingOwner(input.owner),
      reservationId: input.reservationId,
      acceptedAt: input.now,
      retentionExpiresAt: new Date(
        input.now.getTime() + SPEAKING_AUDIO_RETENTION_MS,
      ),
    });
    return result === undefined
      ? undefined
      : coreAsset(result.asset, result.created);
  }

  async releasePublication(
    owner: CoreOwner,
    _publicationStartedAt: Date,
    reservationId?: string,
  ): Promise<void> {
    if (reservationId === undefined) return;
    await this.repository.releasePublication({
      owner: speakingOwner(owner),
      reservationId,
    });
  }
}

export class SpeakingAudioCleanupSource
  implements UploadSessionCleanupRepositoryPort<SpeakingAudioEnvironment>
{
  constructor(private readonly repository: SpeakingDurableCleanupPort) {}

  async cleanupCandidates(input: {
    readonly now: Date;
    readonly orphanBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly CoreCandidate[]> {
    const rows = await this.repository.listDurableCleanupCandidates({
      expiredBefore: input.orphanBefore,
      retentionExpiredBefore: input.now,
      limit: input.limit,
      ...(input.after === undefined ? {} : { after: input.after }),
    });
    return rows.map((row) => ({
      kind: row.kind,
      assetId: row.assetId,
      candidateId: row.candidateId,
      organizationId: row.organizationId,
      endUserId: row.endUserId,
      environment: row.environment,
      ...(row.kind === 'intent' ||
      (row.kind === 'asset' && row.stagingCleanupPending === true)
        ? {
            stagingKey: speakingAudioStagingObjectKey(
              row.organizationId,
              row.assetId,
            ),
          }
        : {}),
      publishedKey: row.objectKey,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      status: row.status,
      ...(row.contentType === undefined
        ? {}
        : { contentType: row.contentType }),
      ...(row.byteSize === undefined ? {} : { byteSize: row.byteSize }),
      orphanBefore: row.kind === 'asset' ? input.now : input.orphanBefore,
      ...(row.reservationId === undefined
        ? {}
        : { reservationId: row.reservationId }),
      ...(row.lastCleanedAt === undefined
        ? {}
        : { lastCleanedAt: row.lastCleanedAt }),
    }));
  }

  async claimCleanupCandidate(
    candidate: CoreCandidate,
    _now: Date,
  ): Promise<CoreCandidate | undefined> {
    const row = speakingCleanupCandidate(candidate);
    if (row === undefined || candidate.orphanBefore === undefined)
      return undefined;
    const claimId = randomUUID();
    const claimed = await this.repository.claimDurableCleanupCandidate({
      candidate: row,
      orphanBefore: candidate.orphanBefore,
      claimId,
      leaseMs: 60_000,
    });
    return claimed ? { ...candidate, claimId } : undefined;
  }

  async removeCleanupCandidate(
    candidate: CoreCandidate,
    storage: UploadSessionCleanupStoragePort<SpeakingAudioEnvironment>,
  ): Promise<'deleted' | 'skipped' | 'failed'> {
    const row = speakingCleanupCandidate(candidate);
    if (row === undefined || candidate.orphanBefore === undefined) {
      return 'skipped';
    }
    let failed = false;
    if (candidate.stagingKey !== undefined) {
      try {
        await storage.deleteStagingObject({
          environment: candidate.environment,
          stagingKey: candidate.stagingKey,
        });
      } catch {
        failed = true;
      }
    }
    try {
      await storage.deletePublishedObject({
        environment: candidate.environment,
        publishedKey: candidate.publishedKey,
      });
    } catch {
      failed = true;
    }
    if (candidate.extraPublishedKey !== undefined) {
      try {
        await storage.deletePublishedObject({
          environment: candidate.environment,
          publishedKey: candidate.extraPublishedKey,
        });
      } catch {
        failed = true;
      }
    }
    if (storage.listPublishedKeysUnder !== undefined) {
      try {
        const prefix = `${candidate.publishedKey}/`;
        const leftovers = await storage.listPublishedKeysUnder({
          environment: candidate.environment,
          prefix,
        });
        for (const key of leftovers) {
          if (key === candidate.extraPublishedKey) continue;
          await storage.deletePublishedObject({
            environment: candidate.environment,
            publishedKey: key,
          });
        }
      } catch {
        failed = true;
      }
    }
    if (failed) return 'failed';
    if (candidate.claimId === undefined) return 'skipped';
    const removed = await this.repository.removeDurableCleanupCandidate({
      candidate: row,
      expiredBefore: candidate.orphanBefore,
      claimId: candidate.claimId,
    });
    return removed ? 'deleted' : 'skipped';
  }
}
