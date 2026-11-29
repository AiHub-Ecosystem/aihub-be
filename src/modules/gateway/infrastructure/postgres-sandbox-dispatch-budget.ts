import { Counter } from '@prometheus-io/client';

import { internalError } from '@/common/errors/app-error';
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
    const now = this.now();
    const { monthNumber, start: monthStart, key: month } = quotaPeriod(now);
    const isTrial = input.organizationId === this.trial?.organizationId;
    const apiKeyId = isTrial ? input.apiKeyId : undefined;

    const outcome = await organizationTransaction(
      this.client,
      input.organizationId,
      async (transaction): Promise<SandboxReservationOutcome> => {
        if (isTrial) {
          if (apiKeyId === undefined || this.trial?.approvedMonth !== month) {
            return 'unavailable';
          }
          // One key can own reservations on each side of UTC month rollover.
          await transaction.$executeRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            apiKeyId,
          );
        }

        // Async Speaking can reserve at submission and dispatch with the same id.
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

        // ponytail: one lock per UTC month serializes the 500/month admission check; split by Organization if dispatch volume makes this a bottleneck.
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

        const reserved = { status: 'reserved', monthStart } as const;
        const organizationCount =
          await transaction.sandboxDispatchReservation.count({
            where: { ...reserved, organizationId: input.organizationId },
          });
        const environmentCount =
          await transaction.sandboxDispatchReservation.count({
            where: reserved,
          });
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
            // Only trial reservations store a key ID. Include previous trial Organizations.
            transaction.sandboxDispatchReservation.count({
              where: { ...reserved, apiKeyId: { not: null } },
            }),
          ]);
          trial = { keyCount, monthlyCount };
          // The transaction can wait on another caller until the next UTC month.
          if (this.trial?.approvedMonth !== quotaPeriod(this.now()).key)
            return 'unavailable';
        }
        const refusal = sandboxDispatchRefusal({
          organizationCount,
          organizationLimit: monthlyLimit,
          environmentCount,
          ...(trial === undefined ? {} : { trial }),
        });
        if (refusal !== undefined) return refusal;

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
    ).catch((error: unknown) => {
      if (isTrial) recordTrialReservation('unavailable');
      throw error;
    });
    if (isTrial) recordTrialReservation(outcome);
    return sandboxReservationAccepted(outcome);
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
