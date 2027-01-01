export const READINESS_PROBES = Symbol('READINESS_PROBES');

export interface ReadinessProbe {
  readonly name: string;
  readonly databaseUrl?: string | undefined;
  readonly poolGroup?: 'general' | 'admission';
  check(timeoutMs: number): Promise<void>;
}

export const RUNTIME_TIER_REPORT = Symbol('RUNTIME_TIER_REPORT');

/**
 * What `/ready` says about the Runtime tier: the one declared, and the
 * database the runtime connection reached, so the deploy path can compare
 * both with the slot it is promoting (ADR-0243).
 */
export interface RuntimeTierReport {
  readonly tier: 'production' | 'sandbox';
  currentDatabase(timeoutMs: number): Promise<string>;
}
