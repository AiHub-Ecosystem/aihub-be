import { internalError } from '@/common/errors/app-error';
import type { PrismaClient } from '@prisma-client/client';

import { isUsableCount } from '@/common/counts/is-usable-count';
import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import type {
  WritingChartRevocationAuditRecord,
  WritingChartRevocationAuditRepositoryPort,
} from '@/modules/writing/chart-uploads/application/lifecycle/writing-chart-revocation.port';
import {
  WRITING_CHART_LOCK_SQL,
  writingChartPublicationLockKey,
} from './postgres-writing-chart-upload.repository';

export const WRITING_CHART_REVOCATION_AUDIT_PRUNE_SQL = `
  WITH candidates AS (
    SELECT id
    FROM writing_chart_revocation_audits
    WHERE occurred_at < $1
    ORDER BY occurred_at, id
    LIMIT $2
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM writing_chart_revocation_audits AS audit
  USING candidates
  WHERE audit.id = candidates.id
  RETURNING audit.id
`;

const nextAuditId = prefixedIdGenerator('wra_');

function auditData(record: WritingChartRevocationAuditRecord) {
  return {
    id: nextAuditId(record.occurredAt),
    assetId: record.assetId,
    actorUserAccountId: record.actorUserAccountId,
    actorSource: record.actorSource,
    occurredAt: record.occurredAt,
    phase: record.phase,
    originOutcome: record.originOutcome,
    edgeOutcome: record.edgeOutcome,
    edgeStatus: record.edgeStatus,
  };
}

export class PostgresWritingChartRevocationAuditRepository
  implements WritingChartRevocationAuditRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async findActiveOperatorAccount(
    username: string,
  ): Promise<string | undefined> {
    const account = await this.client.userAccount.findFirst({
      where: { username, status: 'active' },
      select: { id: true },
    });
    return account?.id;
  }

  async requestRevocation(
    record: Extract<WritingChartRevocationAuditRecord, { phase: 'requested' }>,
    publishingSince: Date,
  ): Promise<{
    readonly publicationPending: boolean;
    readonly objectKeys: readonly string[];
  }> {
    return this.client.$transaction(async (transaction) => {
      const upload = await transaction.writingChartUpload.findUnique({
        where: { id: record.assetId },
        select: { organizationId: true },
      });
      // A pruned row has no publisher left to fence; #816 deletes by key.
      if (upload !== null) {
        // arch-check: imported lock statement uses a bound organization key
        await transaction.$executeRawUnsafe(
          WRITING_CHART_LOCK_SQL,
          writingChartPublicationLockKey(upload.organizationId),
        );
      }
      await transaction.writingChartRevocationAudit.create({
        data: auditData(record),
      });
      const current =
        upload === null
          ? null
          : await transaction.writingChartUpload.findUnique({
              where: { id: record.assetId },
              select: {
                status: true,
                publishedKey: true,
                generationKey: true,
                publicationStartedAt: true,
                publicationUnresolvedAt: true,
              },
            });
      const publicationPending =
        current?.publicationUnresolvedAt !== null &&
        current?.publicationUnresolvedAt !== undefined
          ? true
          : current?.status === 'publishing'
            ? current.publicationStartedAt === null ||
              current.publicationStartedAt > publishingSince
            : current?.status === 'rejected' &&
              current.publicationStartedAt !== null &&
              current.publicationStartedAt > publishingSince;
      if (current?.status === 'open' || current?.status === 'publishing') {
        await transaction.writingChartUpload.updateMany({
          where: {
            id: record.assetId,
            status: current.status,
            publicationStartedAt: current.publicationStartedAt,
          },
          data: {
            status: 'rejected',
            // A legacy publisher has no start time; give its in-flight write
            // the same bounded settle window before declaring the revoke done.
            // Keep a tracked attempt's time so its completion can clear the fence.
            publicationStartedAt: publicationPending
              ? (current.publicationStartedAt ?? record.occurredAt)
              : null,
          },
        });
      }
      const objectKeys = [
        ...new Set(
          [current?.publishedKey, current?.generationKey].filter(
            (key): key is string => key !== undefined && key !== null,
          ),
        ),
      ];
      return {
        publicationPending,
        // A publication may have written either key: the public one (older
        // attempts, or a completed copy) and the attempt's own one (#1206).
        objectKeys,
      };
    });
  }

  async append(record: WritingChartRevocationAuditRecord): Promise<void> {
    await this.client.writingChartRevocationAudit.create({
      data: auditData(record),
    });
  }

  /**
   * Clears the unresolved marker only when the row still names one of the
   * keys the revoke just confirmed absent, so a marker set by a newer attempt
   * is not cleared by an older revoke run (#1206).
   */
  async settleUnresolved(
    assetId: string,
    objectKeys: readonly string[],
  ): Promise<void> {
    if (objectKeys.length === 0) return;
    await this.client.writingChartUpload.updateMany({
      where: {
        id: assetId,
        publicationUnresolvedAt: { not: null },
        OR: [
          { publishedKey: { in: [...objectKeys] } },
          { generationKey: { in: [...objectKeys] } },
        ],
      },
      data: { publicationUnresolvedAt: null },
    });
  }

  async pruneExpired(cutoff: Date, batchSize: number): Promise<number> {
    const rows = await this.client.$queryRawUnsafe<readonly { id: string }[]>(
      WRITING_CHART_REVOCATION_AUDIT_PRUNE_SQL,
      cutoff,
      batchSize,
    );
    return rows.length;
  }

  async countExpired(cutoff: Date): Promise<number> {
    const rows = await this.client.$queryRawUnsafe<
      readonly { count: string }[]
    >(
      `SELECT count(*)::text AS count
       FROM writing_chart_revocation_audits
       WHERE occurred_at < $1`,
      cutoff,
    );
    const count = Number(rows[0]?.count);
    if (!isUsableCount(count)) {
      throw internalError('writing chart audit retention count is invalid');
    }
    return count;
  }
}
