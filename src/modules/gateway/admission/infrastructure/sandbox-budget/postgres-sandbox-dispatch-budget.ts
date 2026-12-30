import { internalError } from '@/common/errors/app-error';
import {
  SANDBOX_ACCOUNT_MONTHLY_LIMIT,
  SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
  SANDBOX_STANDING_MONTHLY_RESERVE,
  type SandboxDispatchPool,
  type SandboxReservationOutcome,
  type TrialDispatchConfiguration,
  sandboxDispatchRefusal,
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
import {
  type PrismaClient,
  type PrismaTransactionClient,
  executeRaw,
  organizationTransaction,
} from '@/modules/persistence/persistence.module';

import {
  type PersistenceClient,
  type SandboxDispatchBudgetConfiguration,
  effectiveAllowance,
  organizationPolicySnapshot,
  recordTrialReservation,
  releaseSandboxDispatchReservations,
} from './postgres-sandbox-dispatch-budget-support';
import { sandboxBudgetMetrics } from './sandbox-budget-metrics';

export {
  releaseSandboxDispatchReservations,
  type SandboxDispatchBudgetConfiguration,
};

export class PostgresSandboxDispatchBudget
  implements SandboxDispatchBudgetPort
{
  private readonly client: PersistenceClient;
  private stopMetrics: (() => void) | undefined;
  private readonly accountMonthlyLimit: number;
  private readonly environmentMonthlyLimit: number;
  private readonly standingMonthlyReserve: number;
  private readonly organizationPolicyReader: PrismaClient | undefined;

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
    this.organizationPolicyReader = configuration?.organizationPolicyReader;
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
    const monthStartValue = monthStart.toISOString().slice(0, 10);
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
          await executeRaw(
            transaction,
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [apiKeyId],
          );
        }

        // ponytail: one month lock preserves shared-cap atomicity; review lock latency before raising the ceiling to 5,000 dispatches (ADR-0222).
        await executeRaw(transaction, 'SELECT pg_advisory_xact_lock($1, $2)', [
          182,
          monthNumber,
        ]);

        // Read after the month lock so duplicate rollover attempts see the move.
        const held =
          await transaction.orm.public.SandboxDispatchReservation.where({
            requestId: input.requestId,
          }).first();
        if (quotaPeriod(this.now()).monthNumber !== monthNumber)
          return 'month_changed';
        if (held !== null) {
          if (
            held.status !== 'reserved' ||
            held.organizationId !== input.organizationId ||
            (apiKeyId !== undefined && held.apiKeyId !== apiKeyId) ||
            held.monthStart > monthStartValue
          )
            return 'reservation_conflict';
        }

        const priorReservation = {
          requestId: input.requestId,
          organizationId: input.organizationId,
          status: 'reserved',
          monthStart: held?.monthStart ?? monthStartValue,
        };
        const refuse = async (
          reason: SandboxReservationOutcome,
        ): Promise<SandboxReservationOutcome> => {
          if (held !== null) {
            await transaction.orm.public.SandboxDispatchReservation.where(
              priorReservation,
            ).updateAndCount({ status: 'released', releasedAt: now });
          }
          return reason;
        };
        if (
          isTrial &&
          (apiKeyId === undefined || this.trial.approvedMonth !== month)
        )
          return refuse('unavailable');
        if (held?.monthStart === monthStartValue)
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
          const moved =
            await transaction.orm.public.SandboxDispatchReservation.where(
              priorReservation,
            ).updateAndCount({ monthStart: monthStartValue });
          return moved === 1 ? 'reserved' : 'reservation_conflict';
        }

        await transaction.orm.public.SandboxDispatchReservation.create({
          requestId: input.requestId,
          organizationId: input.organizationId,
          monthStart: monthStartValue,
          createdAt: now,
          pool: counts.pool,
          ...(apiKeyId === undefined ? {} : { apiKeyId }),
        });
        return 'reserved';
      },
    );
  }

  private async admissionCounts(
    transaction: PrismaTransactionClient,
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
        readonly pool: SandboxDispatchPool;
      })
    | null
  > {
    const admission = await this.resolveAdmissionPolicy(input, state);
    if (admission === null) return null;
    const { pool, accountCreatorId } = admission.policy;
    const monthStartValue = monthStart.toISOString().slice(0, 10);
    const reserved = {
      status: 'reserved',
      monthStart: monthStartValue,
    } as const;
    const organizationCount =
      await transaction.orm.public.SandboxDispatchReservation.where({
        ...reserved,
        organizationId: input.organizationId,
      })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count);
    const environmentCount =
      await transaction.orm.public.SandboxDispatchReservation.where(reserved)
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count);
    const customerPoolCount =
      await transaction.orm.public.SandboxDispatchReservation.where({
        ...reserved,
        pool: 'customer',
      })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count);
    const standingPoolCount =
      await transaction.orm.public.SandboxDispatchReservation.where({
        ...reserved,
        pool: 'standing',
      })
        .aggregate((aggregate) => ({ count: aggregate.count() }))
        .then(({ count }) => count);
    let accountCount: number | undefined;
    if (accountCreatorId !== undefined) {
      accountCount =
        await transaction.orm.public.SandboxDispatchReservation.where(
          (f, { fns }) =>
            fns.and(
              f.status.eq('reserved'),
              f.monthStart.eq(monthStartValue),
              f.pool.eq('customer'),
              f.organizationId.in([...admission.siblingOrganizationIds]),
            ),
        )
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count);
    }
    let trial: Parameters<typeof sandboxDispatchRefusal>[0]['trial'];
    const { apiKeyId } = state;
    if (apiKeyId !== undefined) {
      const [keyCount, monthlyCount] = await Promise.all([
        transaction.orm.public.SandboxDispatchReservation.where({
          organizationId: input.organizationId,
          apiKeyId,
          status: 'reserved',
        }).aggregate((aggregate) => ({ count: aggregate.count() })),
        transaction.orm.public.SandboxDispatchReservation.where((f, { fns }) =>
          fns.and(
            f.status.eq('reserved'),
            f.monthStart.eq(monthStartValue),
            f.apiKeyId.neq(null),
          ),
        ).aggregate((aggregate) => ({ count: aggregate.count() })),
      ]);
      trial = {
        keyCount: keyCount.count,
        monthlyCount: monthlyCount.count,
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

  private async resolveAdmissionPolicy(
    input: SandboxDispatchReservation,
    state: {
      readonly isTrial: boolean;
      readonly heldPool: string | undefined;
    },
  ): Promise<{
    readonly policy: ReturnType<typeof sandboxReservationPolicy>;
    readonly siblingOrganizationIds: readonly string[];
  } | null> {
    try {
      const snapshot = sandboxRequiresOrganizationPolicy(
        state.isTrial,
        state.heldPool,
      )
        ? await organizationPolicySnapshot(
            this.organizationPolicyReader,
            input.organizationId,
          )
        : undefined;
      return {
        policy: sandboxReservationPolicy({
          isTrial: state.isTrial,
          heldPool: state.heldPool,
          organization: snapshot?.policy,
        }),
        siblingOrganizationIds: snapshot?.siblingOrganizationIds ?? [],
      };
    } catch {
      return null;
    }
  }

  async release(organizationId: string, requestId: string): Promise<void> {
    await organizationTransaction(
      this.client,
      organizationId,
      async (transaction) =>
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
      const counts =
        await this.client.orm.public.SandboxDispatchReservation.where({
          status: 'reserved',
          monthStart: monthStart.toISOString().slice(0, 10),
        })
          .groupBy('pool')
          .aggregate((aggregate) => ({ count: aggregate.count() }));
      return {
        customer: counts.find(({ pool }) => pool === 'customer')?.count ?? 0,
        standing: counts.find(({ pool }) => pool === 'standing')?.count ?? 0,
        environmentLimit: this.environmentMonthlyLimit,
        standingReserve: this.standingMonthlyReserve,
      };
    });
  }

  async allowanceFor(
    organizationId: string,
    atMonthStart?: Date,
  ): Promise<SandboxAllowanceSnapshot | null> {
    const now = this.now();
    const currentMonthStart = quotaPeriod(now).start;
    // An explicit month serves a captured baseline (a dump may predate the
    // current one); admission itself always asks for the current month.
    const monthStart = atMonthStart ?? currentMonthStart;
    const monthStartValue = monthStart.toISOString().slice(0, 10);
    const month = quotaPeriod(monthStart).key;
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
            (isTrial && this.trial.approvedMonth !== month)
          )
            return null;
          const reservation = {
            status: 'reserved',
            monthStart: monthStartValue,
          } as const;
          const reserved =
            await transaction.orm.public.SandboxDispatchReservation.where({
              ...reservation,
              organizationId,
            })
              .aggregate((aggregate) => ({ count: aggregate.count() }))
              .then(({ count }) => count);
          const otherTrialReservations = isTrial
            ? await transaction.orm.public.SandboxDispatchReservation.where(
                (f, { fns }) =>
                  fns.and(
                    f.status.eq('reserved'),
                    f.monthStart.eq(monthStartValue),
                    f.organizationId.neq(organizationId),
                    f.apiKeyId.neq(null),
                  ),
              )
                .aggregate((aggregate) => ({ count: aggregate.count() }))
                .then(({ count }) => count)
            : 0;
          const sharedReserved =
            await transaction.orm.public.SandboxDispatchReservation.where(
              reservation,
            )
              .aggregate((aggregate) => ({ count: aggregate.count() }))
              .then(({ count }) => count);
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
  }
}
