import type { WritingChartEnvironment } from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

export type WritingChartOriginRevocationOutcome =
  | 'deleted'
  | 'already_absent'
  | 'failed';

export type WritingChartPublicEdgeOutcome =
  | 'serving'
  | 'not_serving'
  | 'redirect'
  | 'unavailable';

interface WritingChartRevocationAuditEvent {
  readonly assetId: string;
  readonly actorUserAccountId: string;
  readonly actorSource: 'self_declared_operator';
  readonly occurredAt: Date;
}

export type WritingChartRevocationAuditRecord =
  | (WritingChartRevocationAuditEvent & {
      readonly phase: 'requested';
      readonly originOutcome: null;
      readonly edgeOutcome: null;
      readonly edgeStatus: null;
    })
  | (WritingChartRevocationAuditEvent & {
      readonly phase: 'completed';
      readonly originOutcome: WritingChartOriginRevocationOutcome;
      readonly edgeOutcome: WritingChartPublicEdgeOutcome;
      readonly edgeStatus: number | null;
    });

export interface WritingChartRevocationAuditRepositoryPort {
  findActiveOperatorAccount(username: string): Promise<string | undefined>;
  /**
   * Appends the `requested` event under the asset's publication lock, which
   * fences it from publishing again (#1206). `publicationPending` is true when
   * a publication that began after `publishingSince` may still be writing the
   * public object, so the revocation cannot yet be reported complete.
   */
  requestRevocation(
    record: Extract<WritingChartRevocationAuditRecord, { phase: 'requested' }>,
    publishingSince: Date,
  ): Promise<{
    readonly publicationPending: boolean;
    /**
     * Every key a publication of this asset could still be writing, the
     * public key and the attempt generation keys. The caller deletes each.
     */
    readonly objectKeys: readonly string[];
  }>;
  append(record: WritingChartRevocationAuditRecord): Promise<void>;
  pruneExpired(cutoff: Date, batchSize: number): Promise<number>;
  countExpired(cutoff: Date): Promise<number>;
  close?(): Promise<void>;
}

export interface WritingChartRevocationStoragePort {
  deletePublishedObjectIfPresent(input: {
    readonly environment: WritingChartEnvironment;
    readonly publishedKey: string;
  }): Promise<'deleted' | 'already_absent'>;
  /**
   * Every object key under a published prefix, so a revoke can also remove the
   * generation objects of earlier attempts that no row names any more
   * (#1206). Optional so a caller without listing still deletes the named
   * keys.
   */
  listPublishedKeysUnder?(
    input: {
      readonly environment: WritingChartEnvironment;
      readonly prefix: string;
    },
    signal?: AbortSignal,
  ): Promise<readonly string[]>;
}
