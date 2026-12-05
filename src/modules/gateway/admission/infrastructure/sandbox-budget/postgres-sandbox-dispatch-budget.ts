import { Counter } from '@prometheus-io/client';

import { internalError } from '@/common/errors/app-error';
import { registry } from '@/common/observability/metrics/metrics';
import {
  SANDBOX_ACCOUNT_MONTHLY_LIMIT,
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  SANDBOX_STANDING_MONTHLY_RESERVE,
  type SandboxOrganizationPolicy,
  type SandboxReservationOutcome,
  type TrialDispatchConfiguration,
  sandboxDispatchRefusal,
  sandboxOrganizationPolicy,
  sandboxPolicyUnavailable,
  sandboxRequiresOrganizationPolicy,
  sandboxReservationAccepted,
  sandboxReservationPolicy,
  trialOrganizationDispatchLimit,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget-policy';
import type {
  SandboxAllowanceSnapshot,
  SandboxDispatchBudgetPort,
  SandboxDispatchReservation,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { quotaPeriod } from '@/modules/metering/public/quota-counter';
import { organizationTransaction } from '@/modules/persistence/persistence.module';
import type { Prisma, PrismaClient } from '@prisma-client/client';
import { sandboxBudgetMetrics } from './sandbox-budget-metrics';

const trialReservations = new Counter({
  name: 'aihub_sandbox_trial_reservations_total',
  help: 'Sandbox trial reservation decisions by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});
function recordTrialReservation(outcome: SandboxReservationOutcome): void {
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

type PersistenceClient = PrismaClient & { close?: () => Promise<void> };
type AllowanceReader = Pick<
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

async function effectiveAllowance(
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

async function organizationPolicy(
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

export class PostgresSandboxDispatchBudget
  implements SandboxDispatchBudgetPort
{
  private readonly client: PersistenceClient;
  private stopMetrics: (() => void) | undefined;
  private readonly accountMonthlyLimit: number;
  private readonly environmentMonthlyLimit: number;
  private readonly standingMonthlyReserve: number;
  private readonly controlPlaneRead: PrismaClient | undefined;

  constructor(
    client: PersistenceClient,
    private readonly now: () => Date = () => new Date(),
    private readonly trial?: TrialDispatchConfiguration,
    configuration?: SandboxDispatchBudgetConfiguration,
  ) {
    this.client = client;
    this.accountMonthlyLimit =
      configuration?.accountMonthlyLimit ?? SANDBOX_ACCOUNT_MONTHLY_LIMIT;
    this.environmentMonthlyLimit =
      configuration?.environmentMonthlyLimit ??
      SANDBOX_ENVIRONMENT_MONTHLY_LIMIT;
    this.standingMonthlyReserve =
      configuration?.standingMonthlyReserve ?? SANDBOX_STANDING_MONTHLY_RESERVE;
    this.controlPlaneRead = configuration?.controlPlaneRead;
    if (this.standingMonthlyReserve >= this.environmentMonthlyLimit) {
      throw internalError('Sandbox standing reserve exceeds environment limit');
    }
  }

  async reserve(input: SandboxDispatchReservation): Promise<boolean> {
    const isTrial = input.organizationId === this.trial?.organizationId;
    for (;;) {
      const outcome = await this.reserveAt(input, this.now()).catch(
        (error: unknown) => {
          if (isTrial) recordTrialReservation('unavailable');
          throw error;
        },
      );
      if (outcome === 'month_changed') continue;
      if (isTrial) recordTrialReservation(outcome);
      return sandboxReservationAccepted(outcome);
    }
  }

  private async reserveAt(
    input: SandboxDispatchReservation,
    now: Date,
  ): Promise<SandboxReservationOutcome | 'month_changed'> {
    const { monthNumber, start: monthStart, key: month } = quotaPeriod(now);
    const isTrial = input.organizationId === this.trial?.organizationId;
    const apiKeyId = isTrial ? input.apiKeyId : undefined;

    return organizationTransaction(
      this.client,
      input.organizationId,
      async (
        transaction,
      ): Promise<SandboxReservationOutcome | 'month_changed'> => {
        if (apiKeyId !== undefined) {
          // One key can own reservations on each side of UTC month rollover.
          await transaction.$executeRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            apiKeyId,
          );
        }

        // ponytail: one month lock preserves shared-cap atomicity; review lock latency before raising the ceiling to 5,000 dispatches (ADR-0222).
        await transaction.$executeRawUnsafe(
          'SELECT pg_advisory_xact_lock($1, $2)',
          182,
          monthNumber,
        );

        // Read after the month lock so duplicate rollover attempts see the move.
        const held = await transaction.sandboxDispatchReservation.findUnique({
          where: { requestId: input.requestId },
        });
        if (quotaPeriod(this.now()).monthNumber !== monthNumber)
          return 'month_changed';
        if (held !== null) {
          if (
            held.status !== 'reserved' ||
            held.organizationId !== input.organizationId ||
            (apiKeyId !== undefined && held.apiKeyId !== apiKeyId) ||
            held.monthStart > monthStart
          )
            return 'reservation_conflict';
        }

        const priorReservation = {
          requestId: input.requestId,
          organizationId: input.organizationId,
          status: 'reserved',
          monthStart: held?.monthStart ?? monthStart,
        };
        const refuse = async (
          reason: SandboxReservationOutcome,
        ): Promise<SandboxReservationOutcome> => {
          if (held !== null) {
            await transaction.sandboxDispatchReservation.updateMany({
              where: priorReservation,
              data: { status: 'released', releasedAt: now },
            });
          }
          return reason;
        };
        if (
          isTrial &&
          (apiKeyId === undefined || this.trial?.approvedMonth !== month)
        )
          return refuse('unavailable');
        if (held?.monthStart.getTime() === monthStart.getTime())
          return quotaPeriod(this.now()).monthNumber === monthNumber
            ? 'held'
            : 'month_changed';

        const monthlyLimit = await effectiveAllowance(
          transaction,
          input.organizationId,
          monthStart,
        );
        if (monthlyLimit === null) {
          // Commit the old unit's release before reporting a missing policy.
          return refuse('policy_unavailable');
        }

        const counts = await this.admissionCounts(
          transaction,
          input,
          monthStart,
          {
            isTrial,
            heldPool: held?.pool,
            apiKeyId,
            alreadyReserved: held !== null,
          },
        );
        if (counts === null) return refuse('organization_policy_unavailable');
        if (quotaPeriod(this.now()).monthNumber !== monthNumber)
          return 'month_changed';
        const refusal = sandboxDispatchRefusal({
          ...counts,
          organizationLimit: monthlyLimit,
        });
        if (refusal !== undefined) return refuse(refusal);

        if (held !== null) {
          const moved = await transaction.sandboxDispatchReservation.updateMany(
            {
              where: priorReservation,
              data: { monthStart },
            },
          );
          return moved.count === 1 ? 'reserved' : 'reservation_conflict';
        }

        await transaction.sandboxDispatchReservation.create({
          data: {
            requestId: input.requestId,
            organizationId: input.organizationId,
            monthStart,
            createdAt: now,
            pool: counts.pool,
            ...(apiKeyId === undefined ? {} : { apiKeyId }),
          },
        });
        return 'reserved';
      },
    );
  }

  private async admissionCounts(
    transaction: Prisma.TransactionClient,
    input: SandboxDispatchReservation,
    monthStart: Date,
    state: {
      readonly isTrial: boolean;
      readonly heldPool: string | undefined;
      readonly apiKeyId: string | undefined;
      readonly alreadyReserved: boolean;
    },
  ): Promise<
    | (Omit<
        Parameters<typeof sandboxDispatchRefusal>[0],
        'organizationLimit'
      > & {
        readonly pool: 'customer' | 'standing';
      })
    | null
  > {
    let admissionPolicy: ReturnType<typeof sandboxReservationPolicy>;
    try {
      const policy = sandboxRequiresOrganizationPolicy(
        state.isTrial,
        state.heldPool,
      )
        ? await organizationPolicy(this.controlPlaneRead, input.organizationId)
        : undefined;
      admissionPolicy = sandboxReservationPolicy({
        isTrial: state.isTrial,
        heldPool: state.heldPool,
        organization: policy,
      });
    } catch {
      return null;
    }
    const { pool, accountCreatorId } = admissionPolicy;
    const reserved = { status: 'reserved', monthStart } as const;
    const organizationCount =
      await transaction.sandboxDispatchReservation.count({
        where: { ...reserved, organizationId: input.organizationId },
      });
    const environmentCount = await transaction.sandboxDispatchReservation.count(
      {
        where: reserved,
      },
    );
    const customerPoolCount =
      await transaction.sandboxDispatchReservation.count({
        where: { ...reserved, pool: 'customer' },
      });
    const standingPoolCount =
      await transaction.sandboxDispatchReservation.count({
        where: { ...reserved, pool: 'standing' },
      });
    let accountCount: number | undefined;
    if (accountCreatorId !== undefined) {
      const controlPlaneRead = this.controlPlaneRead;
      if (controlPlaneRead === undefined) return null;
      const organizations = await controlPlaneRead.organization
        .findMany({
          where: { createdByUserAccountId: accountCreatorId },
          select: { id: true },
        })
        .catch(() => null);
      if (organizations === null) return null;
      accountCount = await transaction.sandboxDispatchReservation.count({
        where: {
          ...reserved,
          pool: 'customer',
          organizationId: { in: organizations.map(({ id }) => id) },
        },
      });
    }
    let trial: Parameters<typeof sandboxDispatchRefusal>[0]['trial'];
    const { apiKeyId } = state;
    if (apiKeyId !== undefined) {
      const [keyCount, monthlyCount] = await Promise.all([
        transaction.sandboxDispatchReservation.count({
          where: {
            organizationId: input.organizationId,
            apiKeyId,
            status: 'reserved',
          },
        }),
        transaction.sandboxDispatchReservation.count({
          where: { ...reserved, apiKeyId: { not: null } },
        }),
      ]);
      trial = {
        keyCount,
        monthlyCount,
        alreadyReserved: state.alreadyReserved,
      };
    }
    return {
      pool,
      organizationCount,
      environmentCount,
      environmentLimit: this.environmentMonthlyLimit,
      customerPoolCount,
      standingPoolCount,
      standingPoolLimit: this.standingMonthlyReserve,
      ...(accountCount === undefined
        ? {}
        : { accountCount, accountLimit: this.accountMonthlyLimit }),
      ...(trial === undefined ? {} : { trial }),
    };
  }

  async release(organizationId: string, requestId: string): Promise<void> {
    await organizationTransaction(this.client, organizationId, (transaction) =>
      releaseSandboxDispatchReservations(
        transaction,
        organizationId,
        requestId,
        this.now(),
      ),
    );
  }

  onModuleInit(): void {
    this.stopMetrics = sandboxBudgetMetrics.setSource(async () => {
      const { start: monthStart } = quotaPeriod(this.now());
      const counts = await this.client.sandboxDispatchReservation.groupBy({
        by: ['pool'],
        where: { status: 'reserved', monthStart },
        _count: { _all: true },
      });
      return {
        customer:
          counts.find(({ pool }) => pool === 'customer')?._count._all ?? 0,
        standing:
          counts.find(({ pool }) => pool === 'standing')?._count._all ?? 0,
        environmentLimit: this.environmentMonthlyLimit,
        standingReserve: this.standingMonthlyReserve,
      };
    });
  }

  async allowanceFor(
    organizationId: string,
  ): Promise<SandboxAllowanceSnapshot | null> {
    const now = this.now();
    const { start: monthStart, key: month } = quotaPeriod(now);
    try {
      return await organizationTransaction(
        this.client,
        organizationId,
        async (transaction) => {
          const monthlyLimit = await effectiveAllowance(
            transaction,
            organizationId,
            monthStart,
          );
          const isTrial = organizationId === this.trial?.organizationId;
          if (
            monthlyLimit === null ||
            (isTrial && this.trial?.approvedMonth !== month)
          )
            return null;
          const reservation = { status: 'reserved', monthStart } as const;
          const reserved = await transaction.sandboxDispatchReservation.count({
            where: { ...reservation, organizationId },
          });
          const otherTrialReservations = isTrial
            ? await transaction.sandboxDispatchReservation.count({
                where: {
                  ...reservation,
                  organizationId: { not: organizationId },
                  apiKeyId: { not: null },
                },
              })
            : 0;
          const sharedReserved =
            await transaction.sandboxDispatchReservation.count({
              where: reservation,
            });
          return {
            monthlyLimit: isTrial
              ? trialOrganizationDispatchLimit(
                  monthlyLimit,
                  otherTrialReservations,
                )
              : monthlyLimit,
            reserved,
            sharedMonthlyLimit: this.environmentMonthlyLimit,
            sharedReserved,
          };
        },
      );
    } catch {
      return null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopMetrics?.();
    await this.client.close?.();
  }
}
