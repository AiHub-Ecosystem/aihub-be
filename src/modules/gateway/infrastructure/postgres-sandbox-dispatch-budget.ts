import { Counter } from '@prometheus-io/client';

import { registry } from '@/common/observability/metrics/metrics';
import {
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  type SandboxReservationOutcome,
  type TrialDispatchConfiguration,
  sandboxDispatchRefusal,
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

function recordTrialReservation(outcome: SandboxReservationOutcome): void {
  try {
    trialReservations.inc({ outcome });
  } catch {
    // Monitoring cannot change a committed reservation decision.
  }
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

/**
 * A month-specific override replaces the persisted default for that month; a
 * month with no override falls back to the latest default at or before it.
 *
 * null means the policy is missing for this month, which is not the same as an
 * allowance of zero and is never treated as unlimited.
 */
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

export class PostgresSandboxDispatchBudget
  implements SandboxDispatchBudgetPort
{
  private readonly client: PersistenceClient;

  constructor(
    client: PersistenceClient,
    private readonly now: () => Date = () => new Date(),
    private readonly trial?: TrialDispatchConfiguration,
  ) {
    this.client = client;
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

        // ponytail: one lock per UTC month serializes the 500/month admission check; split by Organization if dispatch volume makes this a bottleneck.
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

        const reserved = { status: 'reserved', monthStart } as const;
        const organizationCount =
          await transaction.sandboxDispatchReservation.count({
            where: { ...reserved, organizationId: input.organizationId },
          });
        const environmentCount =
          await transaction.sandboxDispatchReservation.count({
            where: reserved,
          });
        let trial: Parameters<typeof sandboxDispatchRefusal>[0]['trial'];
        if (apiKeyId !== undefined) {
          const [keyCount, monthlyCount] = await Promise.all([
            transaction.sandboxDispatchReservation.count({
              where: {
                organizationId: input.organizationId,
                apiKeyId,
                status: 'reserved',
              },
            }),
            // Only trial reservations store a key ID. Include previous trial Organizations.
            transaction.sandboxDispatchReservation.count({
              where: { ...reserved, apiKeyId: { not: null } },
            }),
          ]);
          trial = {
            keyCount,
            monthlyCount,
            alreadyReserved: held !== null,
          };
        }
        if (quotaPeriod(this.now()).monthNumber !== monthNumber)
          return 'month_changed';
        const refusal = sandboxDispatchRefusal({
          organizationCount,
          organizationLimit: monthlyLimit,
          environmentCount,
          ...(trial === undefined ? {} : { trial }),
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
            ...(apiKeyId === undefined ? {} : { apiKeyId }),
          },
        });
        return 'reserved';
      },
    );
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
          return {
            monthlyLimit: isTrial
              ? trialOrganizationDispatchLimit(
                  monthlyLimit,
                  otherTrialReservations,
                )
              : monthlyLimit,
            reserved,
            sharedMonthlyLimit: SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
            // Counts every Organization on purpose: the shared ceiling is
            // environment-wide. #80 must give this count a named cross-
            // Organization path before a policy covers this table (ADR-0109).
            sharedReserved: await transaction.sandboxDispatchReservation.count({
              where: reservation,
            }),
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
