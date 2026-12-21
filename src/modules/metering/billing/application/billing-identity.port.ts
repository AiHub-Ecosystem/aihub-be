import type { BillingIdentities } from './billing-statement';

export type { BillingIdentities };

/**
 * The closure/adjustment identity read shared by the billing guard, the
 * usage retention guard and the restore baseline (#2440). The billing feature
 * owns the two tables and their SQL in its infrastructure; this port is the
 * storage-neutral typed seam other features consume (ADR-0232).
 */
export interface BillingIdentityReader {
  read(scope?: BillingIdentityScope): Promise<BillingIdentities>;
}

/** One billing month's scope: the Organization and the stored month. */
export interface BillingIdentityScope {
  readonly organizationId: string;
  /** `YYYY-MM`. */
  readonly month: string;
}
