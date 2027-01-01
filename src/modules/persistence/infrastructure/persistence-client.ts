import type { PostgresConnectionRole } from '@/common/observability/metrics/metrics';
import type { PrismaClient } from './prisma-runtime';

/**
 * The persistence seam (ADR-0088, #81).
 *
 * A module takes the client it needs from here rather than opening a pool, so
 * general roles share a pool per URL instead of one per module. The admission
 * token selects reserved capacity when explicitly configured, otherwise the
 * existing Identity client. Clients are chosen by purpose, not by module.
 */

export const RUNTIME_PRISMA_CLIENT = Symbol('RUNTIME_PRISMA_CLIENT');
export const ADMISSION_PRISMA_CLIENT = Symbol('ADMISSION_PRISMA_CLIENT');
export const CONTROL_PLANE_PRISMA_CLIENT = Symbol(
  'CONTROL_PLANE_PRISMA_CLIENT',
);
export const CONTROL_PLANE_READ_PRISMA_CLIENT = Symbol(
  'CONTROL_PLANE_READ_PRISMA_CLIENT',
);
export const EMAIL_DAILY_BUDGET_PRISMA_CLIENT = Symbol(
  'EMAIL_DAILY_BUDGET_PRISMA_CLIENT',
);

export interface PrismaPool {
  readonly totalCount: number;
  readonly idleCount: number;
  readonly options: {
    readonly application_name?: string | undefined;
    readonly max?: number | null | undefined;
    readonly connectionTimeoutMillis?: number | null | undefined;
    readonly idleTimeoutMillis?: number | null | undefined;
    readonly statement_timeout?: false | number | undefined;
    readonly lock_timeout?: number | undefined;
    readonly idle_in_transaction_session_timeout?: number | undefined;
  };
  query(config: {
    readonly text: string;
    readonly values?: unknown[];
    readonly query_timeout?: number;
  }): Promise<{ readonly rows: readonly unknown[] }>;
}

export interface PrismaClientHolder {
  /**
   * The generated client. Using it before a URL is configured throws, which is
   * where a deployment missing a control-plane URL fails: assembling the module
   * graph must still work, so handing it out does not.
   */
  readonly prisma: PrismaClient;

  /**
   * The pool behind it. Exposed so infrastructure can reach the same
   * connections the client uses.
   */
  readonly pool: PrismaPool;

  /** Bounded PostgreSQL readiness that also warms Prisma's contract check. */
  checkConnection(timeoutMs: number): Promise<void>;

  /** The database this client's pool reached, for `/ready` (ADR-0243). */
  currentDatabase(timeoutMs: number): Promise<string>;

  close(): Promise<void>;
}

export interface PrismaClientUrls {
  readonly databaseScope?: 'production' | 'sandbox';
  readonly admissionConnections?: number | undefined;
  readonly poolConnections?: Partial<Record<PostgresConnectionRole, number>>;
  readonly databasePoolerEnabled?: boolean;
  readonly databaseUrl: string | undefined;
  readonly controlPlaneDatabaseUrl: string | undefined;
  readonly controlPlaneReadDatabaseUrl: string | undefined;
  readonly emailDailyBudgetDatabaseUrl: string | undefined;
}

export interface SharedPrismaClients {
  readonly admission: PrismaClientHolder;
  readonly runtime: PrismaClientHolder;
  readonly controlPlane: PrismaClientHolder;
  readonly controlPlaneRead: PrismaClientHolder;
  readonly emailDailyBudget: PrismaClientHolder;
  close(): Promise<void>;
}
