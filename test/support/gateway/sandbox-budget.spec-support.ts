import type { SandboxDispatchPool } from '@/modules/gateway/admission/application/sandbox-dispatch-budget-policy';
import { PostgresSandboxDispatchBudget } from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import {
  type PrismaClient,
  type PrismaClientHolder,
} from '@/modules/persistence/persistence.module';
import {
  prismaFromLegacyUnsafe,
  prismaFromQueryFake,
} from '@/modules/persistence/testing/query-fake-client';

type BudgetClient = ConstructorParameters<
  typeof PostgresSandboxDispatchBudget
>[0];
type FakeDatabaseValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | null
  | object;
type OverrideWhere = {
  readonly organizationId_monthStart?: {
    readonly organizationId: string;
    readonly monthStart: Date | string;
  };
  readonly organizationId?: string;
  readonly monthStart?: Date | string;
};
type ReservationFilter = {
  readonly organizationId?: string | { readonly in: readonly string[] };
  readonly pool?: SandboxDispatchPool;
  readonly apiKeyId?: string | { readonly not: null };
};
type ReservationWhere = ReservationFilter & {
  readonly status: string;
  readonly monthStart: Date | string;
  readonly AND?: readonly ReservationFilter[];
};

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
  reservedByPool?: Partial<Record<SandboxDispatchPool, number>>;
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
    pool?: SandboxDispatchPool;
  }[] = [];
  readonly released: string[] = [];
  readonly locks: (string | number)[][] = [];
  readonly storedMonthStarts: Date[] = [];
  readonly declared: FakeDatabaseValue[][] = [];

  constructor(private readonly policy: FakePolicy = {}) {}

  async transaction<T>(work: (tx: FakeClient) => Promise<T>): Promise<T> {
    return work(this);
  }

  /** The Organization setting statement the transaction seam issues first. */
  async $queryRawUnsafe(
    ...parameters: FakeDatabaseValue[]
  ): Promise<FakeDatabaseValue[]> {
    this.declared.push(parameters);
    return [];
  }

  async $executeRawUnsafe(...parameters: (string | number)[]): Promise<number> {
    this.locks.push(parameters);
    return 0;
  }

  get sandboxAllowanceOverride() {
    return {
      findUnique: async ({ where }: { where: OverrideWhere }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        const unique = where.organizationId_monthStart;
        const organizationId = unique?.organizationId ?? where.organizationId;
        const monthStart = unique?.monthStart ?? where.monthStart;
        if (organizationId === undefined || monthStart === undefined)
          return null;
        const monthStartDate =
          monthStart instanceof Date ? monthStart : new Date(monthStart);
        return (
          this.policy.overrides?.find(
            (row) =>
              row.organizationId === organizationId &&
              row.monthStart.getTime() === monthStartDate.getTime(),
          ) ?? null
        );
      },
    };
  }

  get sandboxAllowanceDefault() {
    return {
      findFirst: async ({
        where,
      }: { where: { monthStart: { lte: Date | string } } }) => {
        if (this.policy.failReads === true)
          throw new Error('relation unavailable');
        const cutoff = new Date(where.monthStart.lte).getTime();
        return (
          this.policy.defaults
            ?.filter((row) => row.monthStart.getTime() <= cutoff)
            .sort(
              (a, b) => b.monthStart.getTime() - a.monthStart.getTime(),
            )[0] ?? null
        );
      },
    };
  }

  get sandboxDispatchReservation() {
    const count = async ({
      where: inputWhere,
    }: { where: ReservationWhere }) => {
      const where = (inputWhere.AND ?? []).reduce<ReservationFilter>(
        (current, condition) => ({ ...current, ...condition }),
        inputWhere,
      );
      if (this.policy.failReads === true)
        throw new Error('connection terminated');
      if (where.apiKeyId !== undefined && typeof where.apiKeyId === 'object')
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
        const held =
          this.policy.held?.find((row) => row.requestId === where.requestId) ??
          null;
        return held === null
          ? null
          : {
              ...held,
              monthStart: held.monthStart.toISOString().slice(0, 10),
            };
      },
      create: async ({
        data,
      }: {
        data: {
          organizationId: string;
          requestId: string;
          monthStart: Date | string;
          pool?: SandboxDispatchPool;
        };
      }) => {
        if (this.policy.failReads === true)
          throw new Error('connection terminated');
        this.created.push({
          organizationId: data.organizationId,
          requestId: data.requestId,
          ...(data.pool === undefined ? {} : { pool: data.pool }),
        });
        this.storedMonthStarts.push(
          data.monthStart instanceof Date
            ? data.monthStart
            : new Date(data.monthStart),
        );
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
  return prismaFromLegacyUnsafe(client);
}

export function organizationPolicyReader(
  creatorId: string | null,
  entitlements: readonly string[] = [],
  organizations: readonly string[] = [],
  readFromStandby = false,
): PrismaClient {
  return prismaFromQueryFake({
    query: async () => [
      {
        createdByUserAccountId: creatorId,
        entitlements: [...entitlements],
        siblingOrganizationIds: [...organizations],
        readFromStandby,
      },
    ],
  });
}

export function organizationPolicyReaderHolder(
  prisma: PrismaClientHolder['prisma'],
): PrismaClientHolder {
  return {
    prisma,
    pool: {
      totalCount: 0,
      idleCount: 0,
      options: {},
      query: async () => ({ rows: [] }),
    },
    checkConnection: async () => {},
    currentDatabase: async () => 'test',
    close: async () => {},
  };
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
