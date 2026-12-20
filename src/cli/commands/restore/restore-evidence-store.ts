import type {
  RestoreBaseline,
  RestoreBaselineWindow,
} from './restore-baseline';

/** The three modes; `check` is the default. */
export type RestoreEvidenceMode = 'capture' | 'check' | 'apply';

/** What the CLI passes `restore:evidence`; `store` is bound by its runtime. */
export interface RestoreEvidenceCliInput {
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly actor: string;
  readonly mode: RestoreEvidenceMode;
  /** Where `--capture` writes; `--check` and `--apply` read it. */
  readonly out?: string;
  readonly baseline?: string;
  readonly restorePoint?: string;
  readonly sourceKind?: 'live' | 'dump';
  readonly dump?: string;
  /** The operator's explicit acceptance of dump-sourced evidence for apply. */
  readonly acknowledgeDumpSource?: boolean;
  readonly dumpSourceReason?: string;
  readonly admissionPolicy?: string;
  readonly store?: RestoreEvidenceStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

/** What capture reads and a baseline stores, minus its identity fields. */
export interface RestoreCapturedEvidence {
  readonly quota: RestoreBaseline['quota'];
  readonly sandbox: RestoreBaseline['sandbox'];
  readonly idempotency: RestoreBaseline['idempotency'];
  readonly usage: RestoreBaseline['usage'];
  readonly billing: RestoreBaseline['billing'];
  readonly requests: RestoreBaseline['requests'];
  readonly dispatchAttempts: RestoreBaseline['dispatchAttempts'];
}

export interface RestoreEvidenceReport {
  readonly lines: readonly string[];
}

/**
 * The seams `restore:evidence` runs against. The CLI implementation binds
 * PostgreSQL, Redis and the Sandbox budget; a spec binds fakes with the same
 * shape.
 */
export interface RestoreEvidenceStore {
  readonly redisDatabase: number | undefined;
  databaseName(): Promise<string>;
  readEvidence(window: RestoreBaselineWindow): Promise<RestoreCapturedEvidence>;
  check(baseline: RestoreBaseline, now: Date): Promise<RestoreEvidenceReport>;
  apply(
    baseline: RestoreBaseline,
    now: Date,
    actor: string,
  ): Promise<RestoreEvidenceReport>;
}
