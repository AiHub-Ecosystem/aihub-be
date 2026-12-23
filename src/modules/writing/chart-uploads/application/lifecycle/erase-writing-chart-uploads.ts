import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
import { isWritingChartErasurePending } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import type {
  WritingChartErasureCandidate,
  WritingChartErasureRepositoryPort,
  WritingChartUploadStoragePort,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';

export interface WritingChartErasureResult {
  readonly erased: number;
  /**
   * Uploads the subject still has after this call: those it had to leave in
   * place and those beyond its limit. A later call retries them.
   */
  readonly pending: number;
  readonly reason_code?: 'chart_store_unavailable';
}

/**
 * Writing chart erasure (#1550): removes every chart upload of one
 * Organization and End-User ID pair from the connected database and its
 * objects from origin storage. Objects go first, so a failed delete keeps the
 * row that a retry needs to find them.
 */
export class EraseWritingChartUploads {
  constructor(
    private readonly repository: WritingChartErasureRepositoryPort,
    private readonly storage: Pick<
      WritingChartUploadStoragePort,
      'deleteStagingObject' | 'deletePublishedObject'
    >,
    private readonly clock: () => Promise<Date>,
  ) {}

  async execute(
    subject: ErasureSubject,
    limit: number,
  ): Promise<WritingChartErasureResult> {
    const now = await this.clock();
    let erased = 0;
    let chartStoreUnavailable = false;
    for (const upload of await this.repository.erasureCandidates(
      subject,
      limit,
    )) {
      if (isWritingChartErasurePending(upload, now)) continue;
      if (!(await this.deleteObjects(upload))) {
        chartStoreUnavailable = true;
        continue;
      }
      const outcome = await this.repository.removeErasedUpload(upload, now);
      if (outcome === 'deleted') erased += 1;
    }
    return {
      erased,
      pending: await this.repository.countByEndUser(subject),
      ...(chartStoreUnavailable
        ? { reason_code: 'chart_store_unavailable' as const }
        : {}),
    };
  }

  private async deleteObjects(
    upload: WritingChartErasureCandidate,
  ): Promise<boolean> {
    try {
      await this.storage.deleteStagingObject({
        environment: upload.environment,
        stagingKey: upload.stagingKey,
      });
      await this.storage.deletePublishedObject({
        environment: upload.environment,
        publishedKey: upload.publishedKey,
      });
      if (upload.generationKey !== null) {
        await this.storage.deletePublishedObject({
          environment: upload.environment,
          publishedKey: upload.generationKey,
        });
      }
      return true;
    } catch {
      return false;
    }
  }
}
