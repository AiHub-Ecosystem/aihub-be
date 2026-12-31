import { randomUUID } from 'node:crypto';

import { internalError } from '@/common/errors/app-error';
import { storeUnavailable } from '@/common/errors/upload-errors';
import type { PrismaClient } from '@/modules/persistence/persistence.module';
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
        const count = await client.orm.public.WritingChartUpload.where(
          (f, { fns }) =>
            fns.and(
              f.organizationId.eq(intent.organizationId),
              f.createdAt.gt(since),
            ),
        )
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count);
        if (count >= WRITING_CHART_ORG_HOURLY_LIMIT) return false;
        await client.orm.public.WritingChartUpload.create({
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
        const row = await client.orm.public.WritingChartUpload.where(
          ownerWhere(owner),
        ).first();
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
        client.orm.public.WritingChartUpload.where((f, { fns }) =>
          fns.and(
            f.id.eq(owner.assetId),
            f.organizationId.eq(owner.organizationId),
            f.endUserId.eq(owner.endUserId),
            f.environment.eq(owner.environment),
            f.status.eq('open'),
            f.expiresAt.gt(now),
          ),
        ).updateAndCount({ status: 'rejected' }),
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
        const row = await client.orm.public.WritingChartUpload.where(
          ownerWhere(input.owner),
        ).first();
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
          client.orm.public.WritingChartUpload.where((f, { fns }) =>
            fns.and(
              f.organizationId.eq(input.owner.organizationId),
              f.status.eq('published'),
              f.publishedAt.gt(since),
            ),
          )
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
          // A reservation past its lease belongs to a publisher that crashed or
          // gave up; it no longer holds a slot (#915). Rows the release before
          // 0055 reserved have no start time and still count.
          client.orm.public.WritingChartUpload.where((f, { fns }) =>
            fns.and(
              f.organizationId.eq(input.owner.organizationId),
              f.status.eq('publishing'),
              fns.or(
                f.publicationStartedAt.eq(null),
                f.publicationStartedAt.gt(publicationLeaseCutoff),
              ),
            ),
          )
            .aggregate((aggregate) => ({ count: aggregate.count() }))
            .then(({ count }) => count),
        ]);
        if (published + publishing >= WRITING_CHART_ORG_HOURLY_LIMIT) {
          return 'limited';
        }
        const generationKey = writingChartGenerationKey(
          input.owner.assetId,
          `${input.now.getTime().toString(36)}-${randomUUID()}`,
        );
        const reservation = await client.orm.public.WritingChartUpload.where(
          (f, { fns }) =>
            fns.and(
              f.id.eq(input.owner.assetId),
              f.organizationId.eq(input.owner.organizationId),
              f.endUserId.eq(input.owner.endUserId),
              f.environment.eq(input.owner.environment),
              f.status.eq(row.status),
              ...(row.status === 'publishing'
                ? [f.publicationStartedAt.lte(publicationLeaseCutoff)]
                : []),
            ),
        ).updateAndCount({
          status: 'publishing',
          publicationStartedAt: input.now,
          // The attempt writes only this key; the public key is a copy made
          // after the publication commits (#1206).
          generationKey,
        });
        return reservation === 1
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
          await client.orm.public.WritingChartUpload.where((f, { fns }) =>
            fns.and(
              f.id.eq(input.owner.assetId),
              f.organizationId.eq(input.owner.organizationId),
              f.endUserId.eq(input.owner.endUserId),
              f.environment.eq(input.owner.environment),
              f.status.in(['publishing', 'rejected']),
              f.publicationStartedAt.eq(input.publicationStartedAt),
            ),
          ).updateAndCount({
            status: 'rejected',
            publicationStartedAt: null,
          });
          return 'revoked';
        }
        const before = await client.orm.public.WritingChartUpload.where(
          ownerWhere(input.owner),
        )
          .select('publicationUnresolvedAttemptAt')
          .first();
        // A committed publication settles this attempt's write, and only this
        // one: a marker an earlier attempt left is kept until that write is
        // fenced or confirmed (#1206).
        const unresolvedIsOlder =
          before?.publicationUnresolvedAttemptAt !== null &&
          before?.publicationUnresolvedAttemptAt !== undefined &&
          before.publicationUnresolvedAttemptAt.getTime() !==
            input.publicationStartedAt.getTime();
        const marked = await client.orm.public.WritingChartUpload.where({
          ...ownerWhere(input.owner),
          status: 'publishing',
          publicationStartedAt: input.publicationStartedAt,
        }).updateAndCount({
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
        });
        if (marked !== 1) return undefined;
        const published = await client.orm.public.WritingChartUpload.where({
          ...ownerWhere(input.owner),
          status: 'published',
        }).first();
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
        await client.orm.public.WritingChartUpload.where({
          ...ownerWhere(owner),
          status: 'publishing',
          publicationStartedAt,
        }).updateAndCount({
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
        });
        if (unresolved && revoked) {
          // A revoke may have moved this attempt's row to `rejected` while its
          // write was still in flight; the update above then matches nothing,
          // but the unknown write still needs its marker. The row is not
          // reopened.
          await client.orm.public.WritingChartUpload.where({
            ...ownerWhere(owner),
            status: 'rejected',
            publicationStartedAt,
          }).updateAndCount({
            publicationUnresolvedAt: new Date(),
            publicationUnresolvedAttemptAt: publicationStartedAt,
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
      this.client.orm.public.WritingChartUpload.where((f, { fns }) => {
        const eligible = fns.or(
          fns.and(
            f.status.in(['open', 'rejected', 'publishing']),
            f.expiresAt.lte(input.orphanBefore),
          ),
          fns.and(
            f.status.eq('published'),
            f.retentionExpiresAt.lte(input.now),
          ),
        );
        if (input.after === undefined) return eligible;
        return fns.and(
          eligible,
          fns.or(
            f.createdAt.gt(input.after.createdAt),
            fns.and(
              f.createdAt.eq(input.after.createdAt),
              f.id.gt(input.after.assetId),
            ),
          ),
        );
      })
        .orderBy([(f) => f.createdAt.asc(), (f) => f.id.asc()])
        .limit(input.limit)
        .all(),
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
    const deleted = await writingChartRun(async () =>
      this.client.orm.public.WritingChartUpload.where((f, { fns }) =>
        fns.and(
          f.id.eq(candidate.assetId),
          f.organizationId.eq(candidate.organizationId),
          f.environment.eq(candidate.environment),
          candidate.kind === 'asset'
            ? f.status.eq('published')
            : f.status.in(['open', 'rejected', 'publishing']),
        ),
      ).deleteAndCount(),
    );
    return deleted === 1;
  }

  async erasureCandidates(
    subject: ErasureSubject,
    limit: number,
  ): Promise<readonly WritingChartErasureCandidate[]> {
    const rows = await writingChartErasureTransaction(
      this.client,
      subject.organizationId,
      async (client) =>
        client.orm.public.WritingChartUpload.where((f, { fns }) =>
          fns.and(
            f.organizationId.eq(subject.organizationId),
            f.endUserId.eq(subject.endUserId),
          ),
        )
          .orderBy([(f) => f.createdAt.asc(), (f) => f.id.asc()])
          .limit(limit)
          .all(),
    );
    return rows.map(mapErasureCandidate);
  }

  async countByEndUser(subject: ErasureSubject): Promise<number> {
    return writingChartErasureTransaction(
      this.client,
      subject.organizationId,
      async (client) =>
        client.orm.public.WritingChartUpload.where({
          organizationId: subject.organizationId,
          endUserId: subject.endUserId,
        })
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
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
        const row =
          await client.orm.public.WritingChartUpload.where(where).first();
        if (row === null) return 'absent';
        const current = mapErasureCandidate(row);
        if (
          hasWritingChartErasureStateChanged(candidate, current) ||
          isWritingChartErasurePending(current, now)
        )
          return 'pending';
        const deleted =
          await client.orm.public.WritingChartUpload.where(
            where,
          ).deleteAndCount();
        return deleted === 1 ? 'deleted' : 'absent';
      },
    );
  }
}
