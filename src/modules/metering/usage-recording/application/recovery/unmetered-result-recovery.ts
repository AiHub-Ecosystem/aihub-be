import {
  OPERATION_CATALOG,
  type OperationDef,
} from '@/catalog/operations/operation-catalog';
import { buildUsageRecord } from '@/modules/metering/usage-recording/application/metering.service';
import type { UnmeteredResultRecoveryRepositoryPort } from '@/modules/metering/usage-recording/application/ports/unmetered-result-recovery-repository.port';
import type { UsageRepositoryPort } from '@/modules/metering/usage-recording/application/ports/usage-repository.port';
import {
  finalizeInputFromStoredMeteringEvidence,
  parseStoredMeteringEvidence,
} from './stored-metering-evidence';

export const UNMETERED_RESULT_RECOVERY_INTERVAL_MS = 5 * 60_000;
export const UNMETERED_RESULT_RECOVERY_BATCH_LIMIT = 100;

const GUARD_MINUTE_MS = 60_000;

type RecoveryCatalog = Readonly<
  Record<
    string,
    Pick<OperationDef, 'meteringMode' | 'downstream' | 'timeoutMs'>
  >
>;

/**
 * Rebuilds missing original Metering records from the evidence stored with
 * each result (ADR-0257, #510). The sweep is the second writer of the
 * original record, still inside the Metering module; it never calls an AI
 * Service and never touches Redis quota — the quota reconciler (ADR-0019)
 * restores counters from the recovered rows.
 *
 * A candidate is only recovered once it committed longer ago than twice
 * its operation's timeout plus one minute, past the background hard
 * deadline, so a slow-but-alive finalization is never raced. Closed
 * billing months are never written into; those stay visible through the
 * `aihub_unmetered_results` gauge for a billing adjustment.
 */
export class UnmeteredResultRecoveryService {
  constructor(
    private readonly repository: UnmeteredResultRecoveryRepositoryPort,
    private readonly usageRepository: UsageRepositoryPort,
    private readonly catalog: RecoveryCatalog = OPERATION_CATALOG,
    private readonly batchLimit: number = UNMETERED_RESULT_RECOVERY_BATCH_LIMIT,
  ) {}

  async recover(now: Date): Promise<number> {
    const recovered = await this.repository.withRecoveryLock(async () =>
      this.recoverLocked(now),
    );
    return recovered ?? 0;
  }

  private async recoverLocked(now: Date): Promise<number> {
    const candidates = await this.repository.findCandidates({
      limit: this.batchLimit,
    });
    let recovered = 0;
    for (const candidate of candidates) {
      const evidence = parseStoredMeteringEvidence(candidate.evidence);
      if (evidence === undefined) continue;
      const operation = this.catalog[evidence.operation];
      if (operation === undefined) continue;
      const guardMs = 2 * operation.timeoutMs + GUARD_MINUTE_MS;
      if (candidate.committedAt.getTime() >= now.getTime() - guardMs) {
        continue;
      }
      const closed = await this.repository.isBillingMonthClosed({
        organizationId: evidence.organizationId,
        occurredAt: new Date(evidence.occurredAt),
      });
      if (closed) continue;
      const record = {
        ...buildUsageRecord(
          finalizeInputFromStoredMeteringEvidence(evidence),
          this.catalog,
        ),
        billableRequests: evidence.billableRequests,
        recoveredAt: now,
      };
      try {
        await this.usageRepository.insert(record);
        recovered += 1;
      } catch {
        // The next tick retries; a row still missing after an hour is
        // surfaced by the gauge instead of being silently dropped.
      }
    }
    return recovered;
  }
}
