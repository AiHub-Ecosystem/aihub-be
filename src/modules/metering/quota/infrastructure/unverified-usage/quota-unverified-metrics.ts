import { Gauge } from '@prometheus-io/client';

import type { OperationId } from '@/catalog/operations/operation-id';
import { registry } from '@/common/observability/metrics/metrics';

export interface QuotaUnverifiedSample {
  readonly operation: OperationId | 'other';
  readonly hardStop: boolean;
  readonly count: number;
}

type QuotaUnverifiedSource = () => Promise<readonly QuotaUnverifiedSample[]>;

let quotaUnverifiedSource: QuotaUnverifiedSource | undefined;
let pendingQuotaUnverifiedRead: Promise<void> | undefined;

async function readQuotaUnverified(): Promise<void> {
  const source = quotaUnverifiedSource;
  if (source === undefined) {
    quotaUnverifiedRecords.reset();
    return Promise.resolve();
  }
  pendingQuotaUnverifiedRead ??= (async () => {
    try {
      const samples = await source();
      quotaUnverifiedRecords.reset();
      for (const sample of samples) {
        quotaUnverifiedRecords.set(
          { operation: sample.operation, hard_stop: String(sample.hardStop) },
          sample.count,
        );
      }
    } catch {
      quotaUnverifiedRecords.reset();
    } finally {
      pendingQuotaUnverifiedRead = undefined;
    }
  })();
  return pendingQuotaUnverifiedRead;
}

const quotaUnverifiedRecords = new Gauge({
  name: 'aihub_quota_unverified_records',
  help: 'Usage records from the last 15 minutes whose quota could not be verified, by operation and the Organization hard stop setting.',
  labelNames: ['operation', 'hard_stop'],
  registers: [registry],
  collect: readQuotaUnverified,
});

export function setQuotaUnverifiedSource(
  source: QuotaUnverifiedSource | undefined,
): void {
  quotaUnverifiedSource = source;
  if (source === undefined) {
    quotaUnverifiedRecords.reset();
  }
}
