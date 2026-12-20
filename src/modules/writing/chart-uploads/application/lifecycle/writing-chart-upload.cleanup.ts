import type {
  UploadSessionCleanupOutcome,
  UploadSessionCleanupRepositoryPort,
  UploadSessionCleanupStoragePort,
} from '@/modules/uploads/public';
import type {
  WritingChartCleanupCandidate,
  WritingChartUploadRepositoryPort,
  WritingChartUploadStoragePort,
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
    private readonly storage: Pick<
      WritingChartUploadStoragePort,
      'deleteStagingObject' | 'deletePublishedObject'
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
    _storage: UploadSessionCleanupStoragePort<WritingChartEnvironment>,
  ): Promise<UploadSessionCleanupOutcome> {
    if (candidate.kind === 'reservation') return 'skipped';
    const writingCandidate: WritingChartCleanupCandidate = {
      kind: candidate.kind,
      assetId: candidate.assetId,
      environment: candidate.environment,
      stagingKey: candidate.stagingKey ?? '',
      publishedKey: candidate.publishedKey,
      createdAt: candidate.createdAt,
    };
    let failed = false;
    if (writingCandidate.stagingKey !== '') {
      try {
        await this.storage.deleteStagingObject({
          environment: candidate.environment,
          stagingKey: writingCandidate.stagingKey,
        });
      } catch {
        failed = true;
      }
    }
    try {
      await this.storage.deletePublishedObject({
        environment: candidate.environment,
        publishedKey: writingCandidate.publishedKey,
      });
    } catch {
      failed = true;
    }
    if (failed) return 'failed';
    const removed =
      await this.repository.removeCleanupCandidate(writingCandidate);
    return removed ? 'deleted' : 'skipped';
  }
}
