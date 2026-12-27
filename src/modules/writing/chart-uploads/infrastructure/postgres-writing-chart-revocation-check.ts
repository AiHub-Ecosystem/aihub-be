import type { PrismaClient } from '@prisma-client/client';

import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import type { WritingEmbedChartRevocationPort } from '@/modules/writing/grading/application/embed-session/writing-embed-image.port';
import { isRevoked } from './postgres-writing-chart-upload-transactions';

export class PostgresWritingChartRevocationCheck
  implements WritingEmbedChartRevocationPort
{
  constructor(private readonly client: PrismaClient) {}

  async isRevoked(assetId: string): Promise<boolean> {
    try {
      return await isRevoked(this.client, assetId);
    } catch (error) {
      throw databaseUnavailableError(
        error,
        'Writing chart revocation check unavailable',
      );
    }
  }
}
