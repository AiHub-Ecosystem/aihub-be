import type { BillingIdentities } from './billing-statement';

export type { BillingIdentities };

/**
 * The closure/adjustment identity read shared by the billing guard, the
 * usage retention guard and the restore baseline (#2440). The billing feature
 * owns the two tables; its infrastructure holds the SQL and mapping, and this
 * port is the typed seam other features consume (ADR-0232).
 */
export interface BillingIdentityPort {
  readonly $queryRawUnsafe: <T = unknown>(
    query: string,
    ...values: unknown[]
  ) => Promise<T>;
}

/** One billing month's scope: the Organization and the stored month date. */
export interface BillingIdentityScope {
  readonly organizationId: string;
  /** `YYYY-MM`. */
  readonly month: string;
}
