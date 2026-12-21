import type {
  RestoreBaseline,
  RestoreBaselineWindow,
} from './restore-baseline';
import type { RestoreWaiver } from './restore-gate';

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
  /** The scratch database the dump was restored into, for a dump source. */
  readonly scratchDatabase?: string;
  /** The operator's explicit acceptance of dump-sourced evidence for apply. */
  readonly acknowledgeDumpSource?: boolean;
  readonly dumpSourceReason?: string;
  readonly admissionPolicy?: string;
  /** Unknown labels to waive, comma separated; needs a reason and policy. */
  readonly waiver?: string;
  readonly waiverReason?: string;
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
  /**
   * Evidence a source could not provide (a dump has no Redis). It is reported
   * as unknown, so it can only be cleared by reconciliation or a waiver.
   */
  readonly unavailable?: readonly string[];
}

export interface RestoreEvidenceReport {
  readonly lines: readonly string[];
  /** Canonical labels of the idempotent effects this run settled. */
  readonly appliedSteps?: readonly string[];
  /** A conflicting row stopped recovery; the step stays retryable. */
  readonly stopped?: 'conflict' | 'failed';
}

export interface RestoreApplyOptions {
  readonly waivers: readonly RestoreWaiver[];
}

/**
 * The seams `restore:evidence` runs against. The CLI implementation binds
 * PostgreSQL, Redis and the Sandbox budget; a spec binds fakes with the same
 * shape.
 */
export interface RestoreEvidenceStore {
  readonly redisDatabase: number | undefined;
  /** The Redis host the counters are read from, without credentials. */
  readonly redisHost?: string;
  databaseName(): Promise<string>;
  /** The PostgreSQL host of the bound connection, without credentials. */
  databaseHost(): Promise<string>;
  readEvidence(window: RestoreBaselineWindow): Promise<RestoreCapturedEvidence>;
  check(baseline: RestoreBaseline, now: Date): Promise<RestoreEvidenceReport>;
  apply(
    baseline: RestoreBaseline,
    now: Date,
    actor: string,
    options: RestoreApplyOptions,
  ): Promise<RestoreEvidenceReport>;
}

/** An unknown neither reconciled nor waived leaves the gate uncleared. */
export class RestoreEvidenceGateError extends Error {
  constructor(readonly open: readonly string[]) {
    super(
      'unresolved restore evidence remains; reconcile it or waive it with a reason and admission policy',
    );
    this.name = 'RestoreEvidenceGateError';
  }
}
