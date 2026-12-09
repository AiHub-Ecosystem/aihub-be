import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import {
  type SandboxOrganizationPolicy,
  type SandboxReservationOutcome,
  sandboxOrganizationPolicy,
  sandboxPolicyUnavailable,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget-policy';
import type { Prisma, PrismaClient } from '@prisma-client/client';

const trialReservations = new Counter({
  name: 'aihub_sandbox_trial_reservations_total',
  help: 'Sandbox trial reservation decisions by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});
export function recordTrialReservation(
  outcome: SandboxReservationOutcome,
): void {
  try {
    trialReservations.inc({ outcome });
  } catch {
    // Monitoring cannot change a committed reservation decision.
  }
}

export interface SandboxDispatchBudgetConfiguration {
  readonly accountMonthlyLimit?: number;
  readonly environmentMonthlyLimit?: number;
  readonly standingMonthlyReserve?: number;
  readonly controlPlaneRead?: PrismaClient;
}

export type PersistenceClient = PrismaClient & { close?: () => Promise<void> };
export type AllowanceReader = Pick<
  PrismaClient,
  'sandboxAllowanceOverride' | 'sandboxAllowanceDefault'
>;

/** Lets callers release reservations inside an existing Organization transaction. */
export async function releaseSandboxDispatchReservations(
  transaction: Prisma.TransactionClient,
  organizationId: string,
  requestIds: string | string[],
  releasedAt: Date,
): Promise<void> {
  await transaction.sandboxDispatchReservation.updateMany({
    where: {
      organizationId,
      requestId:
        typeof requestIds === 'string' ? requestIds : { in: requestIds },
      status: 'reserved',
    },
    data: { status: 'released', releasedAt },
  });
}

export async function effectiveAllowance(
  reader: AllowanceReader,
  organizationId: string,
  monthStart: Date,
): Promise<number | null> {
  const [override, persistedDefault] = await Promise.all([
    reader.sandboxAllowanceOverride.findUnique({
      where: { organizationId_monthStart: { organizationId, monthStart } },
    }),
    reader.sandboxAllowanceDefault.findFirst({
      where: { monthStart: { lte: monthStart } },
      orderBy: { monthStart: 'desc' },
    }),
  ]);
  return override?.allowance ?? persistedDefault?.allowance ?? null;
}

export async function organizationPolicy(
  reader: PrismaClient | undefined,
  organizationId: string,
): Promise<SandboxOrganizationPolicy> {
  if (reader === undefined) throw sandboxPolicyUnavailable();
  try {
    const organization = await reader.organization.findUnique({
      where: { id: organizationId },
      select: { createdByUserAccountId: true, entitlements: true },
    });
    if (organization === null) throw sandboxPolicyUnavailable();
    return sandboxOrganizationPolicy({
      creatorId: organization.createdByUserAccountId,
      entitlements: organization.entitlements,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AppError') throw error;
    throw sandboxPolicyUnavailable();
  }
}
