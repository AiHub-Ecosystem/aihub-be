import type {
  UploadSessionCleanupOutcome,
  UploadSessionCleanupRepositoryPort,
  UploadSessionCleanupStoragePort,
} from '@/modules/uploads/public';
import type {
  WritingChartCleanupCandidate,
  WritingChartUploadRepositoryPort,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import type { WritingChartEnvironment } from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

export class WritingChartCleanupSource
  implements UploadSessionCleanupRepositoryPort<WritingChartEnvironment>
{
  constructor(
    private readonly repository: Pick<
      WritingChartUploadRepositoryPort,
      'cleanupCandidates' | 'removeCleanupCandidate'
    >,
  ) {}

  async cleanupCandidates(
    input: Parameters<
      UploadSessionCleanupRepositoryPort<WritingChartEnvironment>['cleanupCandidates']
    >[0],
  ): ReturnType<
    UploadSessionCleanupRepositoryPort<WritingChartEnvironment>['cleanupCandidates']
  > {
    return this.repository.cleanupCandidates(input);
  }

  async removeCleanupCandidate(
    candidate: Parameters<
      UploadSessionCleanupRepositoryPort<WritingChartEnvironment>['removeCleanupCandidate']
    >[0],
    storage: UploadSessionCleanupStoragePort<WritingChartEnvironment>,
  ): Promise<UploadSessionCleanupOutcome> {
    if (candidate.kind === 'reservation') return 'skipped';
    if (candidate.organizationId === undefined) return 'skipped';
    const writingCandidate: WritingChartCleanupCandidate = {
      kind: candidate.kind,
      assetId: candidate.assetId,
      organizationId: candidate.organizationId,
      environment: candidate.environment,
      stagingKey: candidate.stagingKey ?? '',
      publishedKey: candidate.publishedKey,
      createdAt: candidate.createdAt,
    };
    let failed = false;
    if (writingCandidate.stagingKey !== '') {
      try {
        await storage.deleteStagingObject({
          environment: candidate.environment,
          stagingKey: writingCandidate.stagingKey,
        });
      } catch {
        failed = true;
      }
    }
    try {
      await storage.deletePublishedObject({
        environment: candidate.environment,
        publishedKey: writingCandidate.publishedKey,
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
        const leftovers = await storage.listPublishedKeysUnder({
          environment: candidate.environment,
          prefix: `${candidate.publishedKey}/`,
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
    const removed =
      await this.repository.removeCleanupCandidate(writingCandidate);
    return removed ? 'deleted' : 'skipped';
  }
}
