import { randomUUID } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import type { ErasureSubject } from '@/modules/privacy/public/erasure-subject';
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
  WritingChartUploadLookup,
  WritingChartUploadOwner,
  WritingChartUploadRepositoryPort,
} from '@/modules/writing/chart-uploads/application/upload/writing-chart-upload.port';
import {
  type WritingChartAsset,
  type WritingChartUploadIntent,
  isWritingChartEnvironment,
  writingChartGenerationKey,
} from '@/modules/writing/chart-uploads/domain/writing-chart-upload';
import type { PrismaClient } from '@prisma-client/client';
import {
  advisoryKey,
  mapAsset,
  mapErasureCandidate,
  mapIntent,
  ownerWhere,
  writingChartPublicationLockKey,
} from './postgres-writing-chart-upload-mapping';
import {
  isRevoked,
  lockWritingChart,
  writingChartErasureTransaction,
  writingChartRun,
  writingChartTransaction,
} from './postgres-writing-chart-upload-transactions';

export { writingChartPublicationLockKey };
export { WRITING_CHART_LOCK_SQL } from './postgres-writing-chart-upload-transactions';

export class PostgresWritingChartUploadRepository
  implements WritingChartUploadRepositoryPort, WritingChartErasureRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async createIntent(
    intent: WritingChartUploadIntent,
    rateWindowMs: number = WRITING_CHART_RATE_WINDOW_MS,
  ): Promise<boolean> {
    return writingChartTransaction(
      this.client,
      intent.organizationId,
      async (client) => {
        await lockWritingChart(client, advisoryKey(intent, 'intents'));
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
      },
    );
  }

  async findUpload(
    owner: WritingChartUploadOwner,
  ): Promise<WritingChartUploadLookup> {
    return writingChartTransaction(
      this.client,
      owner.organizationId,
      async (client) => {
        const row = await client.writingChartUpload.findFirst({
          where: ownerWhere(owner),
        });
        if (row === null) return { kind: 'missing' } as const;
        if (await isRevoked(client, row.id))
          return { kind: 'missing' } as const;
        if (['open', 'rejected', 'publishing'].includes(row.status)) {
          return { kind: 'intent', intent: mapIntent(row) } as const;
        }
        const asset = mapAsset(row);
        return asset === undefined
          ? ({ kind: 'missing' } as const)
          : ({ kind: 'asset', asset } as const);
      },
    );
  }

  async rejectIntent(owner: WritingChartUploadOwner, now: Date): Promise<void> {
    await writingChartTransaction(
      this.client,
      owner.organizationId,
      async (client) =>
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
  }): Promise<
    | 'published'
    | 'limited'
    | 'in_progress'
    | 'missing'
    | {
        readonly kind: 'started';
        readonly reservationId: string;
        readonly publishedKey: string;
        readonly generationKey: string;
      }
  > {
    return writingChartTransaction(
      this.client,
      input.owner.organizationId,
      async (client) => {
        await lockWritingChart(
          client,
          advisoryKey(input.owner, 'publications'),
        );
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
        const generationKey = writingChartGenerationKey(
          input.owner.assetId,
          `${input.now.getTime().toString(36)}-${randomUUID()}`,
        );
        const reservation = await client.writingChartUpload.updateMany({
          where: {
            ...ownerWhere(input.owner),
            status: row.status,
            ...(row.status === 'publishing'
              ? { publicationStartedAt: { lte: publicationLeaseCutoff } }
              : {}),
          },
          data: {
            status: 'publishing',
            publicationStartedAt: input.now,
            // The attempt writes only this key; the public key is a copy made
            // after the publication commits (#1206).
            generationKey,
          },
        });
        return reservation.count === 1
          ? {
              kind: 'started',
              reservationId: generationKey,
              publishedKey: row.publishedKey,
              generationKey,
            }
          : 'missing';
      },
    );
  }

  async markPublished(input: {
    readonly owner: WritingChartUploadOwner;
    readonly now: Date;
    readonly publicationStartedAt: Date;
    readonly imageUrl: string;
    /**
     * Materializes the public key from the attempt's generation object. It
     * runs under this method's publication lock, only after the row committed
     * as published and only while no revocation is recorded, so a revoke
     * cannot interleave between the check and the copy (#1206).
     */
    readonly promote?: (sourceKey: string) => Promise<void>;
  }): Promise<WritingChartAsset | 'revoked' | undefined> {
    return writingChartTransaction(
      this.client,
      input.owner.organizationId,
      async (client) => {
        await lockWritingChart(
          client,
          advisoryKey(input.owner, 'publications'),
        );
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
        const before = await client.writingChartUpload.findFirst({
          where: ownerWhere(input.owner),
          select: { publicationUnresolvedAttemptAt: true },
        });
        // A committed publication settles this attempt's write, and only this
        // one: a marker an earlier attempt left is kept until that write is
        // fenced or confirmed (#1206).
        const unresolvedIsOlder =
          before?.publicationUnresolvedAttemptAt !== null &&
          before?.publicationUnresolvedAttemptAt !== undefined &&
          before.publicationUnresolvedAttemptAt.getTime() !==
            input.publicationStartedAt.getTime();
        const marked = await client.writingChartUpload.updateMany({
          where: {
            ...ownerWhere(input.owner),
            status: 'publishing',
            publicationStartedAt: input.publicationStartedAt,
          },
          data: {
            publicationStartedAt: null,
            ...(unresolvedIsOlder
              ? {}
              : {
                  publicationUnresolvedAt: null,
                  publicationUnresolvedAttemptAt: null,
                }),
            status: 'published',
            publishedAt: input.now,
            retentionExpiresAt: new Date(
              input.now.getTime() + WRITING_CHART_RETENTION_MS,
            ),
            imageUrl: input.imageUrl,
          },
        });
        if (marked.count !== 1) return undefined;
        const published = await client.writingChartUpload.findFirst({
          where: { ...ownerWhere(input.owner), status: 'published' },
        });
        if (published === null) return undefined;
        if (published.generationKey !== null && input.promote !== undefined) {
          // Still under the publication lock and past the revocation check,
          // so a revoke either ran before (and this row is rejected) or waits
          // for the copy. A failed copy leaves the generation object for the
          // sweep and no public object.
          await input.promote(published.generationKey);
        }
        return mapAsset(published);
      },
    );
  }

  async releasePublication(
    owner: WritingChartUploadOwner,
    publicationStartedAt: Date,
    _reservationId?: string,
    _beforeStorageWrite?: boolean,
    unresolved = false,
  ): Promise<void> {
    await writingChartTransaction(
      this.client,
      owner.organizationId,
      async (client) => {
        await lockWritingChart(client, advisoryKey(owner, 'publications'));
        const revoked = await isRevoked(client, owner.assetId);
        const status = revoked ? 'rejected' : 'open';
        await client.writingChartUpload.updateMany({
          where: {
            ...ownerWhere(owner),
            status: 'publishing',
            publicationStartedAt,
          },
          data: {
            status,
            publicationStartedAt: null,
            // A write whose outcome is unknown keeps a durable marker: the
            // release must not let a revoke read it as settled (#1206).
            ...(unresolved
              ? {
                  publicationUnresolvedAt: new Date(),
                  // Which attempt it was, so a later success of another
                  // attempt does not clear it.
                  publicationUnresolvedAttemptAt: publicationStartedAt,
                }
              : {}),
          },
        });
        if (unresolved && revoked) {
          // A revoke may have moved this attempt's row to `rejected` while its
          // write was still in flight; the update above then matches nothing,
          // but the unknown write still needs its marker. The row is not
          // reopened.
          await client.writingChartUpload.updateMany({
            where: {
              ...ownerWhere(owner),
              status: 'rejected',
              publicationStartedAt,
            },
            data: {
              publicationUnresolvedAt: new Date(),
              publicationUnresolvedAttemptAt: publicationStartedAt,
            },
          });
        }
      },
    );
  }

  async cleanupCandidates(input: {
    readonly now: Date;
    readonly orphanBefore: Date;
    readonly limit: number;
    readonly after?: { readonly createdAt: Date; readonly assetId: string };
  }): Promise<readonly WritingChartCleanupCandidate[]> {
    const rows = await writingChartRun(async () =>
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
        organizationId: row.organizationId,
        environment: row.environment,
        stagingKey: row.stagingKey,
        publishedKey: row.publishedKey,
        ...(row.generationKey === null
          ? {}
          : { extraPublishedKey: row.generationKey }),
        createdAt: row.createdAt,
      };
    });
  }

  async removeCleanupCandidate(
    candidate: WritingChartCleanupCandidate,
  ): Promise<boolean> {
    const result = await writingChartRun(async () =>
      this.client.writingChartUpload.deleteMany({
        where: {
          id: candidate.assetId,
          organizationId: candidate.organizationId,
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
    subject: ErasureSubject,
    limit: number,
  ): Promise<readonly WritingChartErasureCandidate[]> {
    const rows = await writingChartErasureTransaction(
      this.client,
      subject.organizationId,
      async (client) =>
        client.writingChartUpload.findMany({
          where: {
            organizationId: subject.organizationId,
            endUserId: subject.endUserId,
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: limit,
        }),
    );
    return rows.map(mapErasureCandidate);
  }

  async countByEndUser(subject: ErasureSubject): Promise<number> {
    return writingChartErasureTransaction(
      this.client,
      subject.organizationId,
      async (client) =>
        client.writingChartUpload.count({
          where: {
            organizationId: subject.organizationId,
            endUserId: subject.endUserId,
          },
        }),
    );
  }

  async removeErasedUpload(
    candidate: WritingChartErasureCandidate,
    now: Date,
  ): Promise<'deleted' | 'pending' | 'absent'> {
    return writingChartErasureTransaction(
      this.client,
      candidate.organizationId,
      async (client) => {
        await lockWritingChart(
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
      },
    );
  }
}
