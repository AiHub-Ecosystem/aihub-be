/**
 * The closure and adjustment identities a billing guard compares (#2440),
 * kept beside the statement so both share one exact shape.
 */

export interface ScopedBillingIdentities extends BillingIdentities {
  /** The Organization and month the locked read covered. */
  readonly scope: { readonly organizationId: string; readonly month: string };
}

export interface BillingIdentities {
  readonly closures: readonly {
    readonly organizationId: string;
    readonly month: string;
    readonly operation: string;
    readonly billableRequests: number;
    readonly adjustmentRequests: number;
    readonly totalRequests: number;
    readonly closedBy: string;
    readonly actorSource: string;
    /** ISO-8601, so a restored closure with another timestamp conflicts. */
    readonly closedAt: string;
  }[];
  readonly adjustments: readonly {
    readonly id: string;
    readonly organizationId: string;
    readonly month: string;
    readonly operation: string;
    readonly requests: number;
    readonly reason: string;
    /** The stored `corrects` JSON, validated where a baseline is read. */
    readonly corrects: unknown;
    readonly actor: string;
    readonly actorSource: string;
    readonly createdAt: string;
  }[];
}

export function billingLineKey(
  organizationId: string,
  operation: string,
): string {
  return `${organizationId}\u0000${operation}`;
}

/** Code-unit order, so a statement's line and cap order never depends on locale. */
export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function byOperationKey(
  left: { readonly organizationId: string; readonly operation: string },
  right: { readonly organizationId: string; readonly operation: string },
): number {
  return compareStrings(
    billingLineKey(left.organizationId, left.operation),
    billingLineKey(right.organizationId, right.operation),
  );
}
