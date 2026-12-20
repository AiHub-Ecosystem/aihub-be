import type {
  RestoreBaseline,
  RestoreOperationalEvidence,
} from './restore-baseline';

/**
 * The restore-evidence gate (#2440, ADR-0273): an unknown is cleared only by a
 * reconciliation or by an explicit operator waiver that records an actor, a
 * reason and the admission policy. A waiver clears the obligation; it never
 * creates recovery evidence.
 */
export interface RestoreWaiver {
  readonly unknown: string;
  readonly actor: string;
  readonly reason: string;
  readonly admissionPolicy: string;
  readonly at: string;
}

export interface RestoreGateSummary {
  readonly unresolved: readonly string[];
  readonly waived: readonly RestoreWaiver[];
  /** Unknowns neither reconciled nor waived: the gate is not cleared. */
  readonly open: readonly string[];
  readonly cleared: boolean;
}

function waiverKey(waiver: {
  readonly unknown: string;
}): string {
  return waiver.unknown;
}

/**
 * `unresolved` are the unknown labels this run printed (a gap, a missing row, a
 * truncated inventory). A waiver counts for its own label only, and an empty
 * reason or policy is not a waiver.
 */
export function evaluateRestoreGate(
  baseline: Pick<RestoreBaseline, 'operational'>,
  unresolved: readonly string[],
  newWaivers: readonly RestoreWaiver[] = [],
): RestoreGateSummary {
  const recorded: readonly RestoreWaiver[] = [
    ...(baseline.operational?.waivers ?? []),
    ...newWaivers,
  ].filter(
    (waiver) =>
      waiver.reason.trim().length > 0 &&
      waiver.admissionPolicy.trim().length > 0 &&
      waiver.actor.trim().length > 0,
  );
  const waived = new Map<string, RestoreWaiver>(
    recorded.map((waiver) => [waiverKey(waiver), waiver]),
  );
  const unique = [...new Set(unresolved)];
  const open = unique.filter((label) => !waived.has(label));
  return {
    unresolved: unique,
    waived: [...waived.values()],
    open,
    cleared: open.length === 0,
  };
}

/** The operational section a rerun resumes from. */
export function operationalEvidence(
  baseline: Pick<RestoreBaseline, 'operational'>,
  update: RestoreOperationalEvidence,
): RestoreOperationalEvidence {
  return {
    appliedSteps: [
      ...(baseline.operational?.appliedSteps ?? []),
      ...(update.appliedSteps ?? []),
    ],
    waivers: [
      ...(baseline.operational?.waivers ?? []),
      ...(update.waivers ?? []),
    ],
  };
}
