import { internalError } from '@/common/errors/app-error';
import {
  type PrismaClient,
  executeRaw,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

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
    const account = await this.client.orm.public.UserAccount.where({
      username,
      status: 'active',
    })
      .select('id')
      .first();
    return account?.id;
  }

  async requestRevocation(
    record: Extract<WritingChartRevocationAuditRecord, { phase: 'requested' }>,
    publishingSince: Date,
  ): Promise<{
    readonly publicationPending: boolean;
    readonly objectKeys: readonly string[];
  }> {
    return this.client.transaction(async (transaction) => {
      const upload = await transaction.orm.public.WritingChartUpload.where({
        id: record.assetId,
      })
        .select('organizationId')
        .first();
      // A pruned row has no publisher left to fence; #816 deletes by key.
      if (upload !== null) {
        // arch-check: imported lock statement uses a bound organization key
        await executeRaw(transaction, WRITING_CHART_LOCK_SQL, [
          writingChartPublicationLockKey(upload.organizationId),
        ]);
      }
      await transaction.orm.public.WritingChartRevocationAudit.create(
        auditData(record),
      );
      const current =
        upload === null
          ? null
          : await transaction.orm.public.WritingChartUpload.where({
              id: record.assetId,
            })
              .select(
                'status',
                'publishedKey',
                'generationKey',
                'publicationStartedAt',
                'publicationUnresolvedAt',
              )
              .first();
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
        await transaction.orm.public.WritingChartUpload.where({
          id: record.assetId,
          status: current.status,
          publicationStartedAt: current.publicationStartedAt,
        }).updateAndCount({
          status: 'rejected',
          // A legacy publisher has no start time; give its in-flight write
          // the same bounded settle window before declaring the revoke done.
          // Keep a tracked attempt's time so its completion can clear the fence.
          publicationStartedAt: publicationPending
            ? (current.publicationStartedAt ?? record.occurredAt)
            : null,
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
    await this.client.orm.public.WritingChartRevocationAudit.create(
      auditData(record),
    );
  }

  async pruneExpired(cutoff: Date, batchSize: number): Promise<number> {
    const rows = await queryRawRows<{ id: string }>(
      this.client,
      WRITING_CHART_REVOCATION_AUDIT_PRUNE_SQL,
      [cutoff, batchSize],
      { id: 'pg/text@1' },
    );
    return rows.length;
  }

  async countExpired(cutoff: Date): Promise<number> {
    const rows = await queryRawRows<{ count: string }>(
      this.client,
      `SELECT count(*)::text AS count
       FROM writing_chart_revocation_audits
       WHERE occurred_at < $1`,
      [cutoff],
      { count: 'pg/text@1' },
    );
    const count = Number(rows[0]?.count);
    if (!isUsableCount(count)) {
      throw internalError('writing chart audit retention count is invalid');
    }
    return count;
  }
}
