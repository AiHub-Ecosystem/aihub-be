import type {
  WritingChartContentType,
  WritingChartEnvironment,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

export type WritingEmbedChartImageRef =
  | {
      readonly kind: 'uploaded_chart';
      readonly environment: WritingChartEnvironment;
      readonly key: string;
      readonly assetId: string;
    }
  | {
      readonly kind: 'shared_task1';
      readonly environment: WritingChartEnvironment;
      readonly key: string;
    };

export interface WritingEmbedChartImageObject {
  readonly contentType: WritingChartContentType;
  readonly bytes: Uint8Array;
}

export interface WritingEmbedChartImageStoragePort {
  resolveReference(
    imageUrl: string,
    environment: string,
  ): WritingEmbedChartImageRef | undefined;
  readPublishedObject(
    ref: WritingEmbedChartImageRef,
    signal: AbortSignal,
  ): Promise<WritingEmbedChartImageObject | undefined>;
}

export interface WritingEmbedChartRevocationPort {
  isRevoked(assetId: string): Promise<boolean>;
}

export const WRITING_EMBED_CHART_IMAGE_STORAGE = Symbol(
  'WRITING_EMBED_CHART_IMAGE_STORAGE',
);
export const WRITING_EMBED_CHART_REVOCATION = Symbol(
  'WRITING_EMBED_CHART_REVOCATION',
);
