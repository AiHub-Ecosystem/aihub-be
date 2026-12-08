import { AppError, internalError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import { organizationTransaction } from '@/modules/persistence/persistence.module';
import {
  WRITING_CHART_ORG_HOURLY_LIMIT,
  WRITING_CHART_PUBLICATION_LEASE_MS,
  WRITING_CHART_RATE_WINDOW_MS,
  WRITING_CHART_RETENTION_MS,
  hasWritingChartErasureStateChanged,
  isWritingChartErasurePending,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.policy';
import type {
  WritingChartCleanupCandidate,
  WritingChartErasureCandidate,
  WritingChartErasureRepositoryPort,
  WritingChartErasureSubject,
  WritingChartUploadLookup,
  WritingChartUploadOwner,
  WritingChartUploadRepositoryPort,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import {
  type WritingChartAsset,
  type WritingChartUploadIntent,
  isWritingChartContentType,
  isWritingChartEnvironment,
  isWritingChartUploadStatus,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';
import type {
  Prisma,
  PrismaClient,
  WritingChartUpload as WritingChartUploadModel,
} from '@prisma-client/client';

function mapIntent(row: WritingChartUploadModel): WritingChartUploadIntent {
  if (
    !isWritingChartContentType(row.contentType) ||
    !isWritingChartUploadStatus(row.status) ||
    !isWritingChartEnvironment(row.environment)
  ) {
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      internalError('Writing chart upload intent is invalid'),
    );
  }
  return {
    assetId: row.id,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: row.environment,
    stagingKey: row.stagingKey,
    publishedKey: row.publishedKey,
    contentType: row.contentType,
    byteSize: row.byteSize,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    status: row.status,
  };
}

function mapAsset(row: WritingChartUploadModel): WritingChartAsset | undefined {
  if (row.status === 'deleted') return undefined;
  if (
    row.status !== 'published' ||
    !isWritingChartContentType(row.contentType) ||
    (row.environment !== 'production' && row.environment !== 'sandbox') ||
    row.publishedAt === null ||
    row.retentionExpiresAt === null ||
    row.imageUrl === null
  ) {
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      internalError('Writing chart asset is invalid'),
    );
  }
  return {
    ...mapIntent({ ...row, status: 'open' }),
    status: 'published',
    publishedAt: row.publishedAt,
    retentionExpiresAt: row.retentionExpiresAt,
    imageUrl: row.imageUrl,
  };
}

function mapErasureCandidate(
  row: WritingChartUploadModel,
): WritingChartErasureCandidate {
  if (
    !isWritingChartEnvironment(row.environment) ||
    (row.status !== 'published' && !isWritingChartUploadStatus(row.status))
  )
    throw storeUnavailable(
      'INTERNAL_ERROR',
      'Writing chart store is unavailable',
      false,
      internalError('Writing chart upload is invalid'),
    );
  return {
    assetId: row.id,
    organizationId: row.organizationId,
    endUserId: row.endUserId,
    environment: row.environment,
    stagingKey: row.stagingKey,
    publishedKey: row.publishedKey,
    status: row.status,
    expiresAt: row.expiresAt,
    publicationStartedAt: row.publicationStartedAt,
  };
}

function ownerWhere(owner: WritingChartUploadOwner) {
  return {
    id: owner.assetId,
    organizationId: owner.organizationId,
    endUserId: owner.endUserId,
    environment: owner.environment,
  };
}

function advisoryKey(
  owner: Pick<WritingChartUploadOwner, 'organizationId'>,
  action: string,
) {
  return `${owner.organizationId}:writing-chart:${action}`;
}

/**
 * The lock publication and revocation share (#1206): a revocation requested
 * under it is seen by every later reservation and every later markPublished.
 */
export function writingChartPublicationLockKey(organizationId: string): string {
  return advisoryKey({ organizationId }, 'publications');
}

// Prisma's query path cannot deserialize PostgreSQL's void result.
export const WRITING_CHART_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/** An operator requested this asset's revocation: it may never publish (#1206). */
async function isRevoked(
  client: Prisma.TransactionClient | PrismaClient,
  assetId: string,
): Promise<boolean> {
  const fence = await client.writingChartRevocationAudit.findFirst({
    where: { assetId, phase: 'requested' },
    select: { id: true },
  });
  return fence !== null;
}

export class PostgresWritingChartUploadRepository
  implements WritingChartUploadRepositoryPort, WritingChartErasureRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async createIntent(
    intent: WritingChartUploadIntent,
    rateWindowMs: number = WRITING_CHART_RATE_WINDOW_MS,
  ): Promise<boolean> {
    return this.transaction(intent.organizationId, async (client) => {
      await this.lock(client, advisoryKey(intent, 'intents'));
      const since = new Date(intent.createdAt.getTime() - rateWindowMs);
      const count = await client.writingChartUpload.count({
        where: {
          organizationId: intent.organizationId,
          createdAt: { gt: since },
        },
      });
      if (count >= WRITING_CHART_ORG_HOURLY_LIMIT) return false;
      await client.writingChartUpload.create({
        data: {
          id: intent.assetId,
          organizationId: intent.organizationId,
          endUserId: intent.endUserId,
          environment: intent.environment,
          stagingKey: intent.stagingKey,
          publishedKey: intent.publishedKey,
          contentType: intent.contentType,
          byteSize: intent.byteSize,
          status: 'open',
          createdAt: intent.createdAt,
          expiresAt: intent.expiresAt,
        },
      });
      return true;
    });
  }

  async findUpload(
    owner: WritingChartUploadOwner,
  ): Promise<WritingChartUploadLookup> {
    return this.transaction(owner.organizationId, async (client) => {
      const row = await client.writingChartUpload.findFirst({
        where: ownerWhere(owner),
      });
      if (row === null) return { kind: 'missing' } as const;
      if (await isRevoked(client, row.id)) return { kind: 'missing' } as const;
      if (['open', 'rejected', 'publishing'].includes(row.status)) {
        return { kind: 'intent', intent: mapIntent(row) } as const;
      }
      const asset = mapAsset(row);
      return asset === undefined
        ? ({ kind: 'missing' } as const)
        : ({ kind: 'asset', asset } as const);
    });
  }

  async rejectIntent(owner: WritingChartUploadOwner, now: Date): Promise<void> {
    await this.transaction(owner.organizationId, (client) =>
      client.writingChartUpload.updateMany({
        where: {
          ...ownerWhere(owner),
          status: 'open',
          expiresAt: { gt: now },
        },
        data: { status: 'rejected' },
      }),
    );
  }

  async beginPublication(input: {
    readonly owner: WritingChartUploadOwner;
    readonly now: Date;
    readonly rateWindowMs?: number;
  }): Promise<'started' | 'published' | 'limited' | 'in_progress' | 'missing'> {
    return this.transaction(input.owner.organizationId, async (client) => {
      await this.lock(client, advisoryKey(input.owner, 'publications'));
      const row = await client.writingChartUpload.findFirst({
        where: ownerWhere(input.owner),
      });
      if (row === null || (await isRevoked(client, row.id))) return 'missing';
      if (row.status === 'published') return 'published';
      if (
        !['open', 'publishing'].includes(row.status) ||
        row.expiresAt.getTime() <= input.now.getTime()
      )
        return 'missing';
      const publicationLeaseCutoff = new Date(
        input.now.getTime() - WRITING_CHART_PUBLICATION_LEASE_MS,
      );
      if (row.status === 'publishing') {
        // A null timestamp belongs to a pre-fence release; do not steal a
        // reservation while its publisher could still be writing the object.
        if (
          row.publicationStartedAt === null ||
          row.publicationStartedAt > publicationLeaseCutoff
        ) {
          return 'in_progress';
        }
      }

      const since = new Date(
        input.now.getTime() -
          (input.rateWindowMs ?? WRITING_CHART_RATE_WINDOW_MS),
      );
      const [published, publishing] = await Promise.all([
        client.writingChartUpload.count({
          where: {
            organizationId: input.owner.organizationId,
            status: 'published',
            publishedAt: { gt: since },
          },
        }),
        // A reservation past its lease belongs to a publisher that crashed or
        // gave up; it no longer holds a slot (#915). Rows the release before
        // 0055 reserved have no start time and still count.
        client.writingChartUpload.count({
          where: {
            organizationId: input.owner.organizationId,
            status: 'publishing',
            OR: [
              { publicationStartedAt: null },
              {
                publicationStartedAt: { gt: publicationLeaseCutoff },
              },
            ],
          },
        }),
      ]);
      if (published + publishing >= WRITING_CHART_ORG_HOURLY_LIMIT) {
        return 'limited';
      }
      const reservation = await client.writingChartUpload.updateMany({
        where: {
          ...ownerWhere(input.owner),
          status: row.status,
          ...(row.status === 'publishing'
            ? { publicationStartedAt: { lte: publicationLeaseCutoff } }
            : {}),
        },
        data: { status: 'publishing', publicationStartedAt: input.now },
      });
      return reservation.count === 1 ? 'started' : 'missing';
    });
  }

  async markPublished(input: {
    readonly owner: WritingChartUploadOwner;
    readonly now: Date;
    readonly publicationStartedAt: Date;
    readonly imageUrl: string;
  }): Promise<WritingChartAsset | 'revoked' | undefined> {
    return this.transaction(input.owner.organizationId, async (client) => {
      await this.lock(client, advisoryKey(input.owner, 'publications'));
      if (await isRevoked(client, input.owner.assetId)) {
        await client.writingChartUpload.updateMany({
          where: {
            ...ownerWhere(input.owner),
            status: { in: ['publishing', 'rejected'] },
            publicationStartedAt: input.publicationStartedAt,
          },
          data: {
            status: 'rejected',
            publicationStartedAt: null,
          },
        });
        return 'revoked';
      }
      const marked = await client.writingChartUpload.updateMany({
        where: {
          ...ownerWhere(input.owner),
          status: 'publishing',
          publicationStartedAt: input.publicationStartedAt,
        },
        data: {
          publicationStartedAt: null,
          status: 'published',
          publishedAt: input.now,
          retentionExpiresAt: new Date(
            input.now.getTime() + WRITING_CHART_RETENTION_MS,
          ),
          imageUrl: input.imageUrl,
        },
      });
      if (marked.count !== 1) return undefined;
      const row = await client.writingChartUpload.findFirst({
        where: { ...ownerWhere(input.owner), status: 'published' },
      });
      return row === null ? undefined : mapAsset(row);
    });
  }

  async releasePublication(
    owner: WritingChartUploadOwner,
    publicationStartedAt: Date,
  ): Promise<void> {
    await this.transaction(owner.organizationId, async (client) => {
      await this.lock(client, advisoryKey(owner, 'publications'));
      const status = (await isRevoked(client, owner.assetId))
        ? 'rejected'
        : 'open';
      await client.writingChartUpload.updateMany({
        where: {
          ...ownerWhere(owner),
          status: 'publishing',
          publicationStartedAt,
        },
        data: { status, publicationStartedAt: null },
      });
    });
  }

  async cleanupCandidates(input: {
    readonly now: Date;
    readonly orphanBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly WritingChartCleanupCandidate[]> {
    const rows = await this.run(() =>
      this.client.writingChartUpload.findMany({
        where: {
          AND: [
            {
              OR: [
                {
                  status: { in: ['open', 'rejected', 'publishing'] },
                  expiresAt: { lte: input.orphanBefore },
                },
                { status: 'published', retentionExpiresAt: { lte: input.now } },
              ],
            },
            ...(input.after === undefined
              ? []
              : [
                  {
                    OR: [
                      { createdAt: { gt: input.after.createdAt } },
                      {
                        createdAt: input.after.createdAt,
                        id: { gt: input.after.assetId },
                      },
                    ],
                  },
                ]),
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: input.limit,
      }),
    );
    return rows.map((row) => {
      if (!isWritingChartEnvironment(row.environment))
        throw storeUnavailable(
          'INTERNAL_ERROR',
          'Writing chart store is unavailable',
          false,
          internalError('Writing chart environment is invalid'),
        );
      return {
        kind: row.status === 'published' ? 'asset' : 'intent',
        assetId: row.id,
        environment: row.environment,
        stagingKey: row.stagingKey,
        publishedKey: row.publishedKey,
        createdAt: row.createdAt,
      };
    });
  }

  async removeCleanupCandidate(
    candidate: WritingChartCleanupCandidate,
  ): Promise<boolean> {
    const result = await this.run(() =>
      this.client.writingChartUpload.deleteMany({
        where: {
          id: candidate.assetId,
          environment: candidate.environment,
          status:
            candidate.kind === 'asset'
              ? 'published'
              : { in: ['open', 'rejected', 'publishing'] },
        },
      }),
    );
    return result.count === 1;
  }

  async erasureCandidates(
    subject: WritingChartErasureSubject,
  ): Promise<readonly WritingChartErasureCandidate[]> {
    // ponytail: one read per pair; uploads are capped at 5 an hour per
    // Organization and live about 48 hours. Page on (created_at, id) if
    // either limit grows.
    const rows = await this.erasureTransaction(
      subject.organizationId,
      (client) =>
        client.writingChartUpload.findMany({
          where: {
            organizationId: subject.organizationId,
            endUserId: subject.endUserId,
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
    );
    return rows.map(mapErasureCandidate);
  }

  async removeErasedUpload(
    candidate: WritingChartErasureCandidate,
    now: Date,
  ): Promise<'deleted' | 'pending' | 'absent'> {
    return this.erasureTransaction(candidate.organizationId, async (client) => {
      await this.lock(
        client,
        writingChartPublicationLockKey(candidate.organizationId),
      );
      const where = {
        id: candidate.assetId,
        organizationId: candidate.organizationId,
        endUserId: candidate.endUserId,
      };
      const row = await client.writingChartUpload.findFirst({ where });
      if (row === null) return 'absent';
      const current = mapErasureCandidate(row);
      if (
        hasWritingChartErasureStateChanged(candidate, current) ||
        isWritingChartErasurePending(current, now)
      )
        return 'pending';
      await client.writingChartUpload.deleteMany({ where });
      return 'deleted';
    });
  }

  /** The erasure workflow retries a database outage, so it reads as one. */
  private async erasureTransaction<T>(
    organizationId: string,
    run: (client: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await organizationTransaction(this.client, organizationId, run);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw databaseUnavailableError(error, 'Writing chart store unavailable');
    }
  }

  private async lock(
    client: Prisma.TransactionClient,
    key: string,
  ): Promise<void> {
    await client.$executeRawUnsafe(WRITING_CHART_LOCK_SQL, key);
  }

  private async transaction<T>(
    organizationId: string,
    run: (client: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await organizationTransaction(this.client, organizationId, run);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw storeUnavailable(
        'INTERNAL_ERROR',
        'Writing chart store is unavailable',
        false,
        error,
      );
    }
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw storeUnavailable(
        'INTERNAL_ERROR',
        'Writing chart store is unavailable',
        false,
        error,
      );
    }
  }
}
