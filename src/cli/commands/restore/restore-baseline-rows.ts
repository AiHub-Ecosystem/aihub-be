import { AIHUB_ENVIRONMENTS } from '@/common/request-context/aihub-environment';
import {
  RESTORE_BASELINE_LIMITS,
  type RestoreAllowanceEvidence,
  type RestoreBillingAdjustment,
  type RestoreBillingClosure,
  type RestoreDispatchInventoryRow,
  type RestoreIdempotencyRecord,
  type RestoreOperationalEvidence,
  type RestoreQuotaCounter,
  type RestoreRequestInventoryRow,
  type RestoreSandboxReservation,
  type RestoreUsageCount,
} from './restore-baseline';
import {
  billingAdjustmentTarget,
  boundedRows,
  count,
  invalid,
  month,
  monthDay,
  oneOf,
  record,
  rows,
  signed,
  text,
  timestamp,
} from './restore-baseline-fields';

/** One row reader per baseline section: shape only, no decisions. */

export function quotaRow(value: unknown): RestoreQuotaCounter {
  const entry = record(value, 'quota');
  return {
    organizationId: text(entry['organizationId'], 'quota.organizationId'),
    month: month(entry['month'], 'quota.month'),
    count: count(entry['count'], 'quota.count'),
  };
}

export function sandboxRow(value: unknown): RestoreSandboxReservation {
  const entry = record(value, 'sandbox');
  return {
    requestId: text(entry['requestId'], 'sandbox.requestId'),
    organizationId: text(entry['organizationId'], 'sandbox.organizationId'),
    ...(entry['apiKeyId'] === undefined
      ? {}
      : {
          apiKeyId:
            entry['apiKeyId'] === null
              ? null
              : text(entry['apiKeyId'], 'sandbox.apiKeyId'),
        }),
    monthStart: monthDay(entry['monthStart'], 'sandbox.monthStart'),
    pool: text(entry['pool'], 'sandbox.pool'),
    status: oneOf(
      entry['status'],
      ['reserved', 'released'] as const,
      'sandbox.status',
    ),
  };
}

export function allowanceRow(value: unknown): RestoreAllowanceEvidence {
  const entry = record(value, 'sandbox.allowance');
  return {
    ...(entry['unreadable'] === undefined
      ? {}
      : {
          unreadable: boundedRows(
            entry['unreadable'],
            'sandbox.allowance.unreadable',
            (item) => text(item, 'sandbox.allowance.unreadable'),
            RESTORE_BASELINE_LIMITS.allowanceEffective,
          ),
        }),
    defaults: boundedRows(
      entry['defaults'],
      'sandbox.allowance.defaults',
      (item) => {
        const row = record(item, 'sandbox.allowance.defaults');
        return {
          monthStart: monthDay(
            row['monthStart'],
            'sandbox.allowance.monthStart',
          ),
          allowance: count(row['allowance'], 'sandbox.allowance.allowance'),
        };
      },
      RESTORE_BASELINE_LIMITS.allowanceDefaults,
    ),
    overrides: boundedRows(
      entry['overrides'],
      'sandbox.allowance.overrides',
      (item) => {
        const row = record(item, 'sandbox.allowance.overrides');
        return {
          organizationId: text(
            row['organizationId'],
            'sandbox.allowance.overrides.organizationId',
          ),
          monthStart: monthDay(
            row['monthStart'],
            'sandbox.allowance.monthStart',
          ),
          allowance: count(row['allowance'], 'sandbox.allowance.allowance'),
        };
      },
      RESTORE_BASELINE_LIMITS.allowanceOverrides,
    ),
    effective: boundedRows(
      entry['effective'],
      'sandbox.allowance.effective',
      (item) => {
        const row = record(item, 'sandbox.allowance.effective');
        return {
          organizationId: text(
            row['organizationId'],
            'sandbox.allowance.effective.organizationId',
          ),
          monthStart: monthDay(
            row['monthStart'],
            'sandbox.allowance.effective.monthStart',
          ),
          monthlyLimit: count(
            row['monthlyLimit'],
            'sandbox.allowance.effective.monthlyLimit',
          ),
          reserved: count(
            row['reserved'],
            'sandbox.allowance.effective.reserved',
          ),
          sharedMonthlyLimit: count(
            row['sharedMonthlyLimit'],
            'sandbox.allowance.effective.sharedMonthlyLimit',
          ),
          sharedReserved: count(
            row['sharedReserved'],
            'sandbox.allowance.effective.sharedReserved',
          ),
        };
      },
      RESTORE_BASELINE_LIMITS.allowanceEffective,
    ),
  };
}

export function operationalEntry(value: unknown): RestoreOperationalEvidence {
  const entry = record(value, 'operational');
  return {
    ...(entry['appliedSteps'] === undefined
      ? {}
      : {
          appliedSteps: rows(
            entry['appliedSteps'],
            'operational.appliedSteps',
            (item) => text(item, 'operational.appliedSteps'),
          ),
        }),
    ...(entry['waivers'] === undefined
      ? {}
      : {
          waivers: rows(entry['waivers'], 'operational.waivers', (item) => {
            const row = record(item, 'operational.waivers');
            return {
              unknown: text(row['unknown'], 'operational.waivers.unknown'),
              actor: text(row['actor'], 'operational.waivers.actor'),
              reason: text(row['reason'], 'operational.waivers.reason'),
              admissionPolicy: text(
                row['admissionPolicy'],
                'operational.waivers.admissionPolicy',
              ),
              at: timestamp(row['at'], 'operational.waivers.at'),
            };
          }),
        }),
  };
}

export function idempotencyRow(value: unknown): RestoreIdempotencyRecord {
  const entry = record(value, 'idempotency');
  const keySha256 = text(entry['keySha256'], 'idempotency.keySha256');
  if (!/^[0-9a-f]{64}$/.test(keySha256)) invalid('idempotency.keySha256');
  if (typeof entry['organizationId'] !== 'string') {
    invalid('idempotency.organizationId');
  }
  return {
    operation: text(entry['operation'], 'idempotency.operation'),
    organizationId: entry['organizationId'],
    actorScope:
      typeof entry['actorScope'] === 'string'
        ? entry['actorScope']
        : invalid('idempotency.actorScope'),
    keySha256,
    state: oneOf(
      entry['state'],
      ['pending', 'completed', 'failed'] as const,
      'idempotency.state',
    ),
    expiresAt: timestamp(entry['expiresAt'], 'idempotency.expiresAt'),
  };
}

export function usageRow(value: unknown): RestoreUsageCount {
  const entry = record(value, 'usage');
  return {
    organizationId: text(entry['organizationId'], 'usage.organizationId'),
    operation: text(entry['operation'], 'usage.operation'),
    month: month(entry['month'], 'usage.month'),
    success: count(entry['success'], 'usage.success'),
    billable: count(entry['billable'], 'usage.billable'),
  };
}

export function closureRow(value: unknown): RestoreBillingClosure {
  const entry = record(value, 'billing.closures');
  return {
    organizationId: text(
      entry['organizationId'],
      'billing.closures.organizationId',
    ),
    month: month(entry['month'], 'billing.closures.month'),
    operation: text(entry['operation'], 'billing.closures.operation'),
    billableRequests: count(
      entry['billableRequests'],
      'billing.closures.billableRequests',
    ),
    adjustmentRequests: signed(
      entry['adjustmentRequests'],
      'billing.closures.adjustmentRequests',
    ),
    totalRequests: signed(
      entry['totalRequests'],
      'billing.closures.totalRequests',
    ),
    closedBy: text(entry['closedBy'], 'billing.closures.closedBy'),
    actorSource: text(entry['actorSource'], 'billing.closures.actorSource'),
    closedAt: timestamp(entry['closedAt'], 'billing.closures.closedAt'),
  };
}

export function adjustmentRow(value: unknown): RestoreBillingAdjustment {
  const entry = record(value, 'billing.adjustments');
  if (!('corrects' in entry)) invalid('billing.adjustments.corrects');
  return {
    id: text(entry['id'], 'billing.adjustments.id'),
    organizationId: text(
      entry['organizationId'],
      'billing.adjustments.organizationId',
    ),
    month: month(entry['month'], 'billing.adjustments.month'),
    operation: text(entry['operation'], 'billing.adjustments.operation'),
    requests: signed(entry['requests'], 'billing.adjustments.requests'),
    reason: text(entry['reason'], 'billing.adjustments.reason'),
    corrects: billingAdjustmentTarget(entry['corrects']),
    actor: text(entry['actor'], 'billing.adjustments.actor'),
    actorSource: text(entry['actorSource'], 'billing.adjustments.actorSource'),
    createdAt: timestamp(entry['createdAt'], 'billing.adjustments.createdAt'),
  };
}

export function requestRow(value: unknown): RestoreRequestInventoryRow {
  const entry = record(value, 'requests');
  return {
    requestId: text(entry['requestId'], 'requests.requestId'),
    organizationId: text(entry['organizationId'], 'requests.organizationId'),
    operation: text(entry['operation'], 'requests.operation'),
    environment: oneOf(
      entry['environment'],
      AIHUB_ENVIRONMENTS,
      'requests.environment',
    ),
    outcome: text(entry['outcome'], 'requests.outcome'),
    billableRequests: count(
      entry['billableRequests'],
      'requests.billableRequests',
    ),
    createdAt: timestamp(entry['createdAt'], 'requests.createdAt'),
  };
}

export function dispatchRow(value: unknown): RestoreDispatchInventoryRow {
  const entry = record(value, 'dispatchAttempts');
  return {
    attemptId: text(entry['attemptId'], 'dispatchAttempts.attemptId'),
    requestId: text(entry['requestId'], 'dispatchAttempts.requestId'),
    organizationId: text(
      entry['organizationId'],
      'dispatchAttempts.organizationId',
    ),
    operation: text(entry['operation'], 'dispatchAttempts.operation'),
    environment: oneOf(
      entry['environment'],
      AIHUB_ENVIRONMENTS,
      'dispatchAttempts.environment',
    ),
    outcome:
      entry['outcome'] === null
        ? null
        : text(entry['outcome'], 'dispatchAttempts.outcome'),
    createdAt: timestamp(entry['createdAt'], 'dispatchAttempts.createdAt'),
  };
}
