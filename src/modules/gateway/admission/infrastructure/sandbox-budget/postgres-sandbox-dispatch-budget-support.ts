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
  readonly organizationPolicyReader?: PrismaClient;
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

export interface OrganizationPolicySnapshot {
  readonly policy: SandboxOrganizationPolicy;
  readonly siblingOrganizationIds: readonly string[];
}

/**
 * Reads the Organization and every sibling Organization with the same creator
 * in one statement with its standby projection, so the account cap cannot be
 * widened by a sibling that only the writer has seen (#2355).
 */
export async function organizationPolicySnapshot(
  reader: PrismaClient | undefined,
  organizationId: string,
): Promise<OrganizationPolicySnapshot> {
  if (reader === undefined) throw sandboxPolicyUnavailable();
  try {
    const [organization] = await reader.$queryRaw<
      {
        readonly createdByUserAccountId: string | null;
        readonly entitlements: readonly string[];
        readonly siblingOrganizationIds: readonly string[];
        readonly readFromStandby: boolean;
      }[]
    >`
      SELECT organization.created_by_user_account_id AS "createdByUserAccountId",
             organization.entitlements,
             COALESCE(siblings.ids, ARRAY[]::text[]) AS "siblingOrganizationIds",
             pg_is_in_recovery() AS "readFromStandby"
      FROM organizations AS organization
      LEFT JOIN LATERAL (
        SELECT ARRAY_AGG(sibling.id) AS ids
        FROM organizations AS sibling
        WHERE sibling.created_by_user_account_id IS NOT NULL
          AND sibling.created_by_user_account_id = organization.created_by_user_account_id
      ) AS siblings ON TRUE
      WHERE organization.id = ${organizationId}
    `;
    if (organization === undefined || organization.readFromStandby)
      throw sandboxPolicyUnavailable();
    return {
      policy: sandboxOrganizationPolicy({
        creatorId: organization.createdByUserAccountId,
        entitlements: organization.entitlements,
      }),
      siblingOrganizationIds: organization.siblingOrganizationIds,
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AppError') throw error;
    throw sandboxPolicyUnavailable();
  }
}
