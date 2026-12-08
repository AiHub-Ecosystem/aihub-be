export const AUTH_POSTGRES_READINESS = Symbol('AUTH_POSTGRES_READINESS');

export interface AuthPostgresReadiness {
  check(timeoutMs: number): Promise<void>;
  /** The database the runtime connection reached, for `/ready` (ADR-0243). */
  currentDatabase(timeoutMs: number): Promise<string>;
}
