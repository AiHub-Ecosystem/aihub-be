export interface UnmeteredResultCounts {
  readonly closedMonth: number;
  readonly writeFailedAfter1h: number;
  readonly expiringWithoutUsage: number;
}

/**
 * One stored result whose original Metering record is missing. `evidence`
 * is the raw JSON column; the recovery service parses and validates it
 * before billing from it.
 */
export interface UnmeteredResultCandidate {
  readonly evidence: unknown;
  readonly committedAt: Date;
}

export interface UnmeteredResultRecoveryRepositoryPort {
  /** Stored results with evidence and no original usage row, oldest first. */
  findCandidates(input: {
    readonly limit: number;
  }): Promise<readonly UnmeteredResultCandidate[]>;
  /** Whether the billing month containing `occurredAt` is closed for the Organization (ADR-0097). */
  isBillingMonthClosed(input: {
    readonly organizationId: string;
    readonly occurredAt: Date;
  }): Promise<boolean>;
  /** Counts of results the sweep cannot recover, by reason, for the scrape-time gauge. */
  countUnmeteredByReason(now: Date): Promise<UnmeteredResultCounts>;
  /**
   * Runs `run` while holding the fleet-wide recovery advisory lock.
   * Resolves `undefined` without running it when another slot holds the
   * lock, so one slot runs each tick.
   */
  withRecoveryLock<T>(run: () => Promise<T>): Promise<T | undefined>;
}
