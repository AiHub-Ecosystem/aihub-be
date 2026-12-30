import { internalError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import {
  type BillingAdjustmentTarget,
  type NewBillingAdjustment,
  parseBillingMonth,
} from '@/modules/metering/billing/application/billing-statement';
import type { PostgresRawValue } from '@/modules/persistence/persistence.module';

export function target(
  value: PostgresRawValue | undefined,
): BillingAdjustmentTarget {
  if (isRecord(value)) {
    const requestIds = value['request_ids'];
    if (
      Array.isArray(requestIds) &&
      requestIds.every((id) => typeof id === 'string')
    ) {
      return { requestIds };
    }
    const period = value['period'];
    if (
      isRecord(period) &&
      typeof period['from'] === 'string' &&
      typeof period['to'] === 'string'
    ) {
      return { period: { from: period['from'], to: period['to'] } };
    }
  }
  throw internalError('billing field corrects is invalid');
}

export function existingAdjustment(record: {
  readonly id: string;
  readonly organizationId: string;
  readonly billingMonth: string;
  readonly operation: string;
  readonly requests: number;
  readonly reason: string;
  readonly corrects: PostgresRawValue | undefined;
  readonly actor: string;
}): NewBillingAdjustment {
  return {
    id: record.id,
    organizationId: record.organizationId,
    month: parseBillingMonth(record.billingMonth.slice(0, 7)),
    operation: record.operation,
    requests: record.requests,
    reason: record.reason,
    corrects: target(record.corrects),
    actor: record.actor,
  };
}
