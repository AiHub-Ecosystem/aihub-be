import { serializeRasterImageProcessing } from '@/common/image/raster-image';
import { reserveWritingChartRasterImageProcessing } from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';

export async function serializeWritingChartImageProcessing<T>(
  admission: ReturnType<typeof reserveWritingChartRasterImageProcessing>,
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  return serializeRasterImageProcessing(admission, signal, operation);
}
