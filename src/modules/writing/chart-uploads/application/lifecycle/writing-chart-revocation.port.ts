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
  /**
   * A revoke confirmed the named keys are absent after deleting them, so an
   * unresolved write from an earlier attempt can no longer land and its
   * marker is cleared. A later revoke can then report completion instead of
   * staying pending for the whole retention period (#1206).
   */
  settleUnresolved?(
    assetId: string,
    objectKeys: readonly string[],
  ): Promise<void>;
  pruneExpired(cutoff: Date, batchSize: number): Promise<number>;
  countExpired(cutoff: Date): Promise<number>;
  close?(): Promise<void>;
}

export interface WritingChartRevocationStoragePort {
  deletePublishedObjectIfPresent(input: {
    readonly environment: WritingChartEnvironment;
    readonly publishedKey: string;
  }): Promise<'deleted' | 'already_absent'>;
}
