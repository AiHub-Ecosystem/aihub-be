/**
 * The pre-admission failure budget for Signed User Assertion verification
 * (ADR-0255 section 10): a shared, per-API-key allowance of failed
 * verifications inside a 60-second window, sized by the Organization's
 * `rate_limit_rpm`.
 *
 * A reservation is taken after API-key authentication and before assertion
 * resolution, JWKS work or cryptographic verification. A failed verification
 * keeps it, because that failure is what the budget counts; a successful
 * verification, or an outage that is not the caller's failure, releases it.
 * The reserve is atomic in shared state, so the reservations outstanding for
 * one key never exceed its limit: concurrent failures cannot multiply the
 * verification work by process count or by in-flight requests.
 *
 * The budget is per API key, unlike the aggregate Organization commercial RPM
 * allowance that graded admission applies later. It is a separate control from
 * JWKS caching and CryptoKey memoization (#1714), JWKS key-count bounds
 * (#1129, #1811) and the aggregate caller ceiling (#2149): a cached key set
 * still counts a bad signature once.
 */

export interface UserAssertionFailureBudgetRequest {
  /** The authenticated API key the allowance belongs to. */
  readonly keyId: string;
  /** The Organization's configured `rate_limit_rpm`. */
  readonly limit: number;
}

/** Returns one unit to the window. A failed release only under-admits. */
export interface UserAssertionFailureBudgetReservation {
  release(): Promise<void>;
}

export type UserAssertionFailureBudgetDecision =
  | {
      readonly allowed: true;
      readonly reservation: UserAssertionFailureBudgetReservation;
    }
  | {
      readonly allowed: false;
      /** Time until the current window resets, in milliseconds. */
      readonly retryAfterMs: number;
    };

export interface UserAssertionFailureBudgetPort {
  /**
   * Takes one unit for a verification about to run, or refuses once the
   * window's allowance is spent. The window starts at its first reservation
   * and resets 60 seconds later; a refusal names the remaining time so the
   * caller's `Retry-After` is accurate.
   */
  reserveFailure(
    request: UserAssertionFailureBudgetRequest,
  ): Promise<UserAssertionFailureBudgetDecision>;
}

export const USER_ASSERTION_FAILURE_BUDGET = Symbol(
  'USER_ASSERTION_FAILURE_BUDGET',
);
