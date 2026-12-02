import { Counter, Gauge } from '@prometheus-io/client';

import { internalError } from '@/common/errors/app-error';
import { registry } from '@/common/observability/metrics/metrics';
import {
  SANDBOX_ACCOUNT_MONTHLY_LIMIT,
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  SANDBOX_STANDING_MONTHLY_RESERVE,
  type SandboxReservationOutcome,
  type TrialDispatchConfiguration,
  sandboxDispatchRefusal,
  sandboxOrganizationPolicy,
  sandboxPolicyUnavailable,
  sandboxReservationAccepted,
  trialOrganizationDispatchLimit,
} from '@/modules/gateway/application/sandbox-dispatch-budget-policy';
import type {
  SandboxAllowanceSnapshot,
  SandboxDispatchBudgetPort,
  SandboxDispatchReservation,
} from '@/modules/gateway/application/sandbox-dispatch-budget.port';
import { quotaPeriod } from '@/modules/metering/public/quota-counter';
import { organizationTransaction } from '@/modules/persistence/persistence.module';
import type { Prisma, PrismaClient } from '@prisma-client/client';

const trialReservations = new Counter({
  name: 'aihub_sandbox_trial_reservations_total',
  help: 'Sandbox trial reservation decisions by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});
const sandboxReservations = new Gauge({
  name: 'aihub_sandbox_dispatch_reservations',
  help: 'Reserved Sandbox dispatches by pool.',
  labelNames: ['pool'],
  registers: [registry],
});
const sandboxLimits = new Gauge({
  name: 'aihub_sandbox_dispatch_limit',
  help: 'Configured Sandbox dispatch limit by pool.',
  labelNames: ['pool'],
  registers: [registry],
});

function recordTrialReservation(outcome: SandboxReservationOutcome): void {
  try {
    trialReservations.inc({ outcome });
  } catch {
    // Monitoring cannot change a committed reservation decision.
  }
}

function recordUsage(
  environmentCount: number,
  customerCount: number,
  standingCount: number,
  environmentLimit: number,
  standingReserve: number,
): void {
  try {
    sandboxReservations.set({ pool: 'environment' }, environmentCount);
    sandboxReservations.set({ pool: 'customer' }, customerCount);
    sandboxReservations.set({ pool: 'standing' }, standingCount);
    sandboxLimits.set({ pool: 'environment' }, environmentLimit);
    sandboxLimits.set({ pool: 'customer' }, environmentLimit - standingReserve);
    sandboxLimits.set({ pool: 'standing' }, standingReserve);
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

type OrganizationPolicy = {
  readonly creatorId: string;
  readonly standing: boolean;
};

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
): Promise<OrganizationPolicy> {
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
    const now = this.now();
    const { monthNumber, start: monthStart, key: month } = quotaPeriod(now);
    const isTrial = input.organizationId === this.trial?.organizationId;
    const apiKeyId = isTrial ? input.apiKeyId : undefined;
    const governed = this.controlPlaneRead !== undefined;

    const outcome = await organizationTransaction(
      this.client,
      input.organizationId,
      async (transaction): Promise<SandboxReservationOutcome> => {
        if (isTrial) {
          if (apiKeyId === undefined || this.trial?.approvedMonth !== month) {
            return 'unavailable';
          }
          await transaction.$executeRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            apiKeyId,
          );
        }

        const held = await transaction.sandboxDispatchReservation.findUnique({
          where: { requestId: input.requestId },
        });
        if (held !== null) {
          if (
            isTrial &&
            this.trial?.approvedMonth !== quotaPeriod(this.now()).key
          )
            return 'unavailable';
          return held.status === 'reserved' &&
            held.organizationId === input.organizationId &&
            (apiKeyId === undefined || held.apiKeyId === apiKeyId)
            ? 'held'
            : 'reservation_conflict';
        }

        // ponytail: one lock per UTC month serializes the Sandbox admission check; split by Organization if dispatch volume makes this a bottleneck.
        await transaction.$executeRawUnsafe(
          'SELECT pg_advisory_xact_lock($1, $2)',
          182,
          monthNumber,
        );

        const monthlyLimit = await effectiveAllowance(
          transaction,
          input.organizationId,
          monthStart,
        );
        if (monthlyLimit === null) {
          throw internalError('Sandbox allowance policy is unavailable');
        }

        const policy =
          governed && !isTrial
            ? await organizationPolicy(
                this.controlPlaneRead,
                input.organizationId,
              )
            : undefined;
        const reserved = { status: 'reserved', monthStart } as const;
        const organizationCount =
          await transaction.sandboxDispatchReservation.count({
            where: { ...reserved, organizationId: input.organizationId },
          });
        const environmentCount =
          await transaction.sandboxDispatchReservation.count({
            where: reserved,
          });
        const customerPoolCount = governed
          ? await transaction.sandboxDispatchReservation.count({
              where: { ...reserved, pool: 'customer' },
            })
          : 0;
        const standingPoolCount = governed
          ? await transaction.sandboxDispatchReservation.count({
              where: { ...reserved, pool: 'standing' },
            })
          : 0;
        let accountCount: number | undefined;
        if (policy?.standing === false) {
          const controlPlaneRead = this.controlPlaneRead;
          if (controlPlaneRead === undefined) {
            throw sandboxPolicyUnavailable();
          }
          const organizations = await controlPlaneRead.organization
            .findMany({
              where: { createdByUserAccountId: policy.creatorId },
              select: { id: true },
            })
            .catch(() => {
              throw sandboxPolicyUnavailable();
            });
          accountCount = await transaction.sandboxDispatchReservation.count({
            where: {
              ...reserved,
              pool: 'customer',
              organizationId: { in: organizations.map(({ id }) => id) },
            },
          });
        }
        let trial: { keyCount: number; monthlyCount: number } | undefined;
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
          trial = { keyCount, monthlyCount };
          if (this.trial?.approvedMonth !== quotaPeriod(this.now()).key)
            return 'unavailable';
        }
        const refusal = sandboxDispatchRefusal({
          organizationCount,
          organizationLimit: monthlyLimit,
          ...(accountCount === undefined
            ? {}
            : { accountCount, accountLimit: this.accountMonthlyLimit }),
          environmentCount,
          environmentLimit: this.environmentMonthlyLimit,
          ...(governed
            ? {
                customerPoolCount,
                customerPoolLimit:
                  this.environmentMonthlyLimit - this.standingMonthlyReserve,
                standingPoolCount,
                standingPoolLimit: this.standingMonthlyReserve,
              }
            : {}),
          ...(trial === undefined ? {} : { trial }),
        });
        if (refusal !== undefined) return refusal;

        await transaction.sandboxDispatchReservation.create({
          data: {
            requestId: input.requestId,
            organizationId: input.organizationId,
            monthStart,
            createdAt: now,
            ...(governed
              ? { pool: policy?.standing ? 'standing' : 'customer' }
              : {}),
            ...(apiKeyId === undefined ? {} : { apiKeyId }),
          },
        });
        recordUsage(
          environmentCount + 1,
          customerPoolCount + (policy?.standing ? 0 : 1),
          standingPoolCount + (policy?.standing ? 1 : 0),
          this.environmentMonthlyLimit,
          this.standingMonthlyReserve,
        );
        return 'reserved';
      },
    ).catch((error: unknown) => {
      if (isTrial) recordTrialReservation('unavailable');
      throw error;
    });
    if (isTrial) recordTrialReservation(outcome);
    return sandboxReservationAccepted(outcome);
  }

  async release(organizationId: string, requestId: string): Promise<void> {
    await organizationTransaction(
      this.client,
      organizationId,
      async (transaction) => {
        const { start: monthStart } = quotaPeriod(this.now());
        await releaseSandboxDispatchReservations(
          transaction,
          organizationId,
          requestId,
          this.now(),
        );
        const reservation = { status: 'reserved', monthStart } as const;
        const [environmentCount, customerPoolCount, standingPoolCount] =
          await Promise.all([
            transaction.sandboxDispatchReservation.count({
              where: reservation,
            }),
            transaction.sandboxDispatchReservation.count({
              where: { ...reservation, pool: 'customer' },
            }),
            transaction.sandboxDispatchReservation.count({
              where: { ...reservation, pool: 'standing' },
            }),
          ]);
        recordUsage(
          environmentCount,
          customerPoolCount,
          standingPoolCount,
          this.environmentMonthlyLimit,
          this.standingMonthlyReserve,
        );
      },
    );
  }

  async onModuleInit(): Promise<void> {
    await this.refreshUsage();
  }

  private async refreshUsage(): Promise<void> {
    const { start: monthStart } = quotaPeriod(this.now());
    const reservation = { status: 'reserved', monthStart } as const;
    try {
      const [environmentCount, customerPoolCount, standingPoolCount] =
        await Promise.all([
          this.client.sandboxDispatchReservation.count({ where: reservation }),
          this.client.sandboxDispatchReservation.count({
            where: { ...reservation, pool: 'customer' },
          }),
          this.client.sandboxDispatchReservation.count({
            where: { ...reservation, pool: 'standing' },
          }),
        ]);
      recordUsage(
        environmentCount,
        customerPoolCount,
        standingPoolCount,
        this.environmentMonthlyLimit,
        this.standingMonthlyReserve,
      );
    } catch {
      // Monitoring cannot change admission or release decisions.
    }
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
    await this.client.close?.();
  }
}
