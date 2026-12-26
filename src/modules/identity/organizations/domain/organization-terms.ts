/** The commercial terms an operator states for an Organization (ADR-0041). */
export interface OrganizationTerms {
  readonly entitlements: readonly string[];
  readonly rateLimitRpm: number;
  readonly maxConcurrent: number;
  /** `null` is no ceiling; `0` is no Production access (ADR-0271). */
  readonly monthlyRequestQuota: number | null;
  readonly hardStopOnQuota: boolean;
}

/** An absent term stays untouched, which `null` cannot say for the quota. */
export type OrganizationTermsRequest = Partial<OrganizationTerms>;

/**
 * The names an Organization Audit Event may carry. The audit domain restates
 * this list, so a term added here does not compile until it is added there.
 */
export type OrganizationTermName =
  | 'entitlements'
  | 'rate_limit_rpm'
  | 'max_concurrent'
  | 'monthly_request_quota'
  | 'hard_stop_on_quota';

export interface OrganizationTermChange {
  readonly term: OrganizationTermName;
  readonly from: OrganizationTerms[keyof OrganizationTerms];
  readonly to: OrganizationTerms[keyof OrganizationTerms];
}

const TERMS = [
  ['entitlements', 'entitlements'],
  ['rateLimitRpm', 'rate_limit_rpm'],
  ['maxConcurrent', 'max_concurrent'],
  ['monthlyRequestQuota', 'monthly_request_quota'],
  ['hardStopOnQuota', 'hard_stop_on_quota'],
] as const satisfies readonly (readonly [
  keyof OrganizationTerms,
  OrganizationTermName,
])[];

/** Entitlements are a set: their order and repeats carry no meaning. */
function sameTerm(
  left: OrganizationTerms[keyof OrganizationTerms],
  right: OrganizationTerms[keyof OrganizationTerms],
): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return left === right;
  const held = new Set<unknown>(left);
  const wanted = new Set<unknown>(right);
  return (
    held.size === wanted.size && [...wanted].every((value) => held.has(value))
  );
}

/** The requested terms that differ from the ones held, in a fixed order. */
export function organizationTermChanges(
  current: OrganizationTerms,
  requested: OrganizationTermsRequest,
): readonly OrganizationTermChange[] {
  return TERMS.flatMap(([key, term]) => {
    const to = requested[key];
    if (to === undefined || sameTerm(current[key], to)) return [];
    return [{ term, from: current[key], to }];
  });
}
