import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import {
  type SandboxOrganizationPolicy,
  type SandboxReservationOutcome,
  sandboxOrganizationPolicy,
  sandboxPolicyUnavailable,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget-policy';
import {
  type PostgresJsonValue,
  type PrismaClient,
  type PrismaTransactionClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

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
export type AllowanceReader =
  | Pick<PrismaClient, 'orm'>
  | Pick<PrismaTransactionClient, 'orm'>;

/** Lets callers release reservations inside an existing Organization transaction. */
export async function releaseSandboxDispatchReservations(
  transaction: PrismaTransactionClient,
  organizationId: string,
  requestIds: string | string[],
  releasedAt: Date,
): Promise<void> {
  await transaction.orm.public.SandboxDispatchReservation.where((f, { fns }) =>
    fns.and(
      f.organizationId.eq(organizationId),
      typeof requestIds === 'string'
        ? f.requestId.eq(requestIds)
        : f.requestId.in(requestIds),
      f.status.eq('reserved'),
    ),
  ).updateAndCount({ status: 'released', releasedAt });
}

export async function effectiveAllowance(
  reader: AllowanceReader,
  organizationId: string,
  monthStart: Date,
): Promise<number | null> {
  const month = monthStart.toISOString().slice(0, 10);
  const [override, persistedDefault] = await Promise.all([
    reader.orm.public.SandboxAllowanceOverride.where({
      organizationId,
      monthStart: month,
    }).first(),
    reader.orm.public.SandboxAllowanceDefault.where((f) =>
      f.monthStart.lte(month),
    )
      .orderBy((f) => f.monthStart.desc())
      .first(),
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
    const [organization] = await queryRawRows<{
      readonly createdByUserAccountId: string | null;
      readonly entitlements: PostgresJsonValue;
      readonly siblingOrganizationIds: PostgresJsonValue;
      readonly readFromStandby: boolean;
    }>(
      reader,
      `
      SELECT organization.created_by_user_account_id AS "createdByUserAccountId",
             to_jsonb(organization.entitlements) AS entitlements,
             COALESCE(to_jsonb(siblings.ids), '[]'::jsonb) AS "siblingOrganizationIds",
             pg_is_in_recovery() AS "readFromStandby"
      FROM organizations AS organization
      LEFT JOIN LATERAL (
        SELECT ARRAY_AGG(sibling.id) AS ids
        FROM organizations AS sibling
        WHERE sibling.created_by_user_account_id IS NOT NULL
          AND sibling.created_by_user_account_id = organization.created_by_user_account_id
      ) AS siblings ON TRUE
      WHERE organization.id = $1
    `,
      [organizationId],
      {
        createdByUserAccountId: 'pg/text@1',
        entitlements: 'pg/jsonb@1',
        siblingOrganizationIds: 'pg/jsonb@1',
        readFromStandby: 'pg/bool@1',
      },
    );
    if (organization === undefined || organization.readFromStandby)
      throw sandboxPolicyUnavailable();
    return {
      policy: sandboxOrganizationPolicy({
        creatorId: organization.createdByUserAccountId,
        entitlements: stringArray(organization.entitlements),
      }),
      siblingOrganizationIds: stringArray(organization.siblingOrganizationIds),
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AppError') throw error;
    throw sandboxPolicyUnavailable();
  }
}

function stringArray(value: PostgresJsonValue): readonly string[] {
  if (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string')
  ) {
    return value;
  }
  throw sandboxPolicyUnavailable();
}
