import type { SandboxDispatchPool } from '@/modules/gateway/admission/application/sandbox-dispatch-budget-policy';
import { PostgresSandboxDispatchBudget } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import type { PrismaClientHolder } from '@/modules/persistence/persistence.module';
import type { PrismaClient } from '@prisma-client/client';

type BudgetClient = ConstructorParameters<
  typeof PostgresSandboxDispatchBudget
>[0];

export type SandboxPool = SandboxDispatchPool;

export const OCTOBER = new Date('2026-10-13T09:00:00.000Z');
export const OCTOBER_START = new Date('2026-10-01T00:00:00.000Z');
export const NOVEMBER_START = new Date('2026-11-01T00:00:00.000Z');

interface PolicyRow {
  readonly monthStart: Date;
  readonly allowance: number;
}

interface FakePolicy {
  defaults?: readonly PolicyRow[];
  overrides?: readonly (PolicyRow & { readonly organizationId: string })[];
  reservedByOrganization?: Record<string, number>;
  reservedByKey?: Record<string, number>;
  trialReserved?: number;
  reserved?: number;
  reservedByPool?: Partial<Record<SandboxPool, number>>;
  failReads?: boolean;
  held?: readonly {
    requestId: string;
    organizationId: string;
    status: string;
    monthStart: Date;
  }[];
}

export class FakeClient {
  readonly created: {
    organizationId: string;
    requestId: string;
    pool?: SandboxPool;
  }[] = [];
  readonly released: string[] = [];
  readonly locks: (string | number)[][] = [];
  readonly storedMonthStarts: Date[] = [];
  readonly declared: unknown[][] = [];

  constructor(private readonly policy: FakePolicy = {}) {}

  async $transaction<T>(work: (tx: FakeClient) => Promise<T>): Promise<T> {
    return work(this);
  }

  /** The Organization setting statement the transaction seam issues first. */
  async $queryRawUnsafe(...parameters: unknown[]): Promise<unknown[]> {
    this.declared.push(parameters);
    return [];
  }

  async $executeRawUnsafe(...parameters: (string | number)[]): Promise<number> {
    this.locks.push(parameters);
    return 0;
  }

  get sandboxAllowanceOverride() {
    return {
      findUnique: async ({
        where,
      }: {
        where: {
          organizationId_monthStart: {
            organizationId: string;
            monthStart: Date;
          };
        };
      }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        return (
          this.policy.overrides?.find(
            (row) =>
              row.organizationId ===
                where.organizationId_monthStart.organizationId &&
              row.monthStart.getTime() ===
                where.organizationId_monthStart.monthStart.getTime(),
          ) ?? null
        );
      },
    };
  }

  get sandboxAllowanceDefault() {
    return {
      findFirst: async ({
        where,
      }: { where: { monthStart: { lte: Date } } }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        return (
          this.policy.defaults
            ?.filter((row) => row.monthStart <= where.monthStart.lte)
            .sort(
              (a, b) => b.monthStart.getTime() - a.monthStart.getTime(),
            )[0] ?? null
        );
      },
    };
  }

  get sandboxDispatchReservation() {
    const count = async ({
      where,
    }: {
      where: {
        status: string;
        monthStart: Date;
        organizationId?: string | { in: string[] };
        pool?: SandboxPool;
        apiKeyId?: string | { not: null };
      };
    }) => {
      if (this.policy.failReads === true)
        throw new Error('connection terminated');
      if (where.apiKeyId && typeof where.apiKeyId === 'object')
        return this.policy.trialReserved ?? 0;
      if (typeof where.apiKeyId === 'string')
        return this.policy.reservedByKey?.[where.apiKeyId] ?? 0;
      if (where.organizationId === undefined && where.pool !== undefined) {
        return this.policy.reservedByPool?.[where.pool] ?? 0;
      }
      if (where.organizationId === undefined) return this.policy.reserved ?? 0;
      if (typeof where.organizationId === 'object') {
        return where.organizationId.in.reduce(
          (total, organizationId) =>
            total + (this.policy.reservedByOrganization?.[organizationId] ?? 0),
          0,
        );
      }
      return this.policy.reservedByOrganization?.[where.organizationId] ?? 0;
    };
    return {
      count,
      findUnique: async ({ where }: { where: { requestId: string } }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        return (
          this.policy.held?.find((row) => row.requestId === where.requestId) ??
          null
        );
      },
      create: async ({
        data,
      }: {
        data: {
          organizationId: string;
          requestId: string;
          monthStart: Date;
          pool?: SandboxPool;
        };
      }) => {
        if (this.policy.failReads === true)
          throw new Error('connection terminated');
        this.created.push({
          organizationId: data.organizationId,
          requestId: data.requestId,
          ...(data.pool === undefined ? {} : { pool: data.pool }),
        });
        this.storedMonthStarts.push(data.monthStart);
        return data;
      },
      updateMany: async ({ where }: { where: { requestId: string } }) => {
        this.released.push(where.requestId);
        return { count: 1 };
      },
    };
  }

  async close(): Promise<void> {}
}

/** The fake implements only the delegates the adapter touches. */
export function asBudgetClient(client: FakeClient): BudgetClient {
  return client as unknown as BudgetClient;
}

export function organizationPolicyReader(
  creatorId: string | null,
  entitlements: readonly string[] = [],
  organizations: readonly string[] = [],
  readFromStandby = false,
): PrismaClient {
  return {
    $queryRaw: async () => [
      {
        createdByUserAccountId: creatorId,
        entitlements: [...entitlements],
        siblingOrganizationIds: [...organizations],
        readFromStandby,
      },
    ],
  } as unknown as PrismaClient;
}

export function organizationPolicyReaderHolder(
  prisma: PrismaClientHolder['prisma'],
): PrismaClientHolder {
  return { prisma } as unknown as PrismaClientHolder;
}

export function createBudget(
  client: BudgetClient,
  now?: () => Date,
  trial?: ConstructorParameters<typeof PostgresSandboxDispatchBudget>[2],
  configuration?: ConstructorParameters<
    typeof PostgresSandboxDispatchBudget
  >[3],
): PostgresSandboxDispatchBudget {
  return new PostgresSandboxDispatchBudget(client, now, trial, {
    organizationPolicyReader: organizationPolicyReader('usr_creator'),
    ...configuration,
  });
}
