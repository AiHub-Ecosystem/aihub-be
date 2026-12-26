/**
 * The Identity-owned EXISTS fragment that retains a pending account a
 * Membership holds, bound into the expiry statements by the composition
 * root (#1041, #2631). `accountAlias` is a literal at the one call site,
 * never a request value.
 */
export type MembershipRetentionPredicate = (accountAlias: string) => string;
