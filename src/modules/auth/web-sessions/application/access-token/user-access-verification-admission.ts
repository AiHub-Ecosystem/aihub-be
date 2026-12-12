export interface UserAccessVerificationAdmissionLimits {
  readonly attemptsPerCallerGroup: number;
  readonly windowMs: number;
  readonly maxInFlight: number;
  readonly maxCallerGroups: number;
}

export interface UserAccessVerificationTicket {
  /** Frees the verification slot; call once the verifier has settled. */
  verificationFinished(): void;
  /** Returns the caller group's unit; call once the credential is accepted. */
  accepted(): void;
}

export type UserAccessVerificationDecision =
  | { readonly admitted: true; readonly ticket: UserAccessVerificationTicket }
  | {
      readonly admitted: false;
      readonly reason: 'caller_budget';
      readonly retryAfterMs: number;
    }
  | { readonly admitted: false; readonly reason: 'capacity' };

interface Window {
  count: number;
  readonly resetAt: number;
}

/** ADR-0253 records the measurement these values are tied to. */
export const USER_ACCESS_VERIFICATION_ADMISSION_LIMITS: UserAccessVerificationAdmissionLimits =
  {
    attemptsPerCallerGroup: 120,
    windowMs: 60_000,
    maxInFlight: 256,
    maxCallerGroups: 10_000,
  };

export const USER_ACCESS_VERIFICATION_ADMISSION = Symbol(
  'USER_ACCESS_VERIFICATION_ADMISSION',
);

/**
 * ADR-0253: bounds User Access JWT verification work before any signature is
 * checked. Process-local on purpose: the cost it bounds is this process's CPU,
 * so it needs no Redis and behaves the same during a Redis outage.
 */
export class UserAccessVerificationAdmission {
  private readonly windows = new Map<string, Window>();
  private inFlight = 0;

  constructor(
    private readonly limits: UserAccessVerificationAdmissionLimits,
    private readonly now: () => number = Date.now,
  ) {}

  admit(callerGroup: string): UserAccessVerificationDecision {
    const now = this.now();
    const existing = this.windows.get(callerGroup);
    const window =
      existing === undefined || existing.resetAt <= now
        ? { count: 0, resetAt: now + this.limits.windowMs }
        : existing;
    if (window.count >= this.limits.attemptsPerCallerGroup) {
      return {
        admitted: false,
        reason: 'caller_budget',
        retryAfterMs: window.resetAt - now,
      };
    }
    if (this.inFlight >= this.limits.maxInFlight) {
      return { admitted: false, reason: 'capacity' };
    }
    window.count += 1;
    if (!this.windows.has(callerGroup)) this.evictOldestWhenFull();
    this.windows.set(callerGroup, window);
    this.inFlight += 1;
    let finished = false;
    let refunded = false;
    return {
      admitted: true,
      ticket: {
        verificationFinished: () => {
          if (finished) return;
          finished = true;
          this.inFlight -= 1;
        },
        accepted: () => {
          if (refunded) return;
          refunded = true;
          this.refund(callerGroup, window);
        },
      },
    };
  }

  get trackedCallerGroups(): number {
    return this.windows.size;
  }

  private evictOldestWhenFull(): void {
    if (this.windows.size < this.limits.maxCallerGroups) return;
    // ponytail: insertion-order eviction keeps memory bounded; a flood from more
    // groups than the cap resets the oldest budgets, and maxInFlight still bounds
    // the work. An LRU or per-prefix rollup is the upgrade if that is observed.
    const oldest = this.windows.keys().next().value;
    if (oldest !== undefined) this.windows.delete(oldest);
  }

  private refund(callerGroup: string, window: Window): void {
    // A unit spent in a window that has since closed is not owed to the next.
    if (this.windows.get(callerGroup) !== window) return;
    window.count -= 1;
    if (window.count === 0) this.windows.delete(callerGroup);
  }
}
