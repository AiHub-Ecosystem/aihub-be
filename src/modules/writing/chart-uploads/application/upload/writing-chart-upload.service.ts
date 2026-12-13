import type { RequestContext } from '@/common/request-context/request-context';
import {
  LegacyUploadCompletionQueue,
  type UploadSessionServicePort,
} from '@/modules/uploads/public';
import type { WritingChartUploadServicePort } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import type {
  WritingChartAsset,
  WritingChartContentType,
  WritingChartEnvironment,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

/** Maps Writing's vocabulary onto the shared core; no lifecycle logic here. */
export class WritingChartUploadService
  implements WritingChartUploadServicePort
{
  private readonly completions = new LegacyUploadCompletionQueue();

  constructor(
    private readonly core: UploadSessionServicePort<
      WritingChartContentType,
      WritingChartEnvironment,
      WritingChartAsset
    >,
  ) {}

  async create(input: {
    readonly context: RequestContext;
    readonly contentType: string;
    readonly byteSize: number;
  }): ReturnType<WritingChartUploadServicePort['create']> {
    return this.core.create(input);
  }

  async refresh(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): ReturnType<WritingChartUploadServicePort['refresh']> {
    return this.core.refresh(input);
  }

  async complete(input: {
    readonly context: RequestContext;
    readonly assetId: string;
  }): Promise<WritingChartAsset> {
    const { organizationId, userId, environment } = input.context;
    return this.completions.run(
      JSON.stringify([organizationId, userId, environment, input.assetId]),
      async () => this.core.complete(input),
    );
  }
}
