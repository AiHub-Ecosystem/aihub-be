export type ErasureEnvironment = 'production' | 'sandbox' | 'control_plane';

export type ErasureStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'unresolved'
  | 'action_required'
  | 'held';

export type WorkflowStatus =
  | 'in_progress'
  | 'action_required'
  | 'completed'
  | 'abandoned';

export interface StepDefinition {
  readonly environment: ErasureEnvironment;
  readonly name: string;
  /** Same-environment predecessors. */
  readonly after: readonly string[];
  /** Control-plane step whose completion lifts this hold. */
  readonly heldBy?: string;
}

const RUNTIME = ['production', 'sandbox'] as const;

export const END_USER_ERASURE_STEPS: readonly StepDefinition[] = [
  ...RUNTIME.flatMap((environment): StepDefinition[] => [
    { environment, name: 'drain', after: [] },
    { environment, name: 'writing_chart_uploads', after: ['drain'] },
    { environment, name: 'speaking_audio', after: ['drain'] },
    {
      environment,
      name: 'speaking_grading_jobs',
      after: ['drain'],
      heldBy: 'speaking_provider',
    },
    {
      environment,
      name: 'speaking_result_ownership',
      after: ['speaking_grading_jobs'],
      heldBy: 'speaking_provider',
    },
    { environment, name: 'idempotency_records', after: ['drain'] },
    // Attempts cascade from the exercise row.
    { environment, name: 'writing_practice_exercises', after: ['drain'] },
    {
      environment,
      name: 'usage_records',
      after: [
        'writing_chart_uploads',
        'speaking_audio',
        // A completing Speaking worker still writes its actor, so usage waits
        // for the job and ownership erasure (#2259).
        'speaking_grading_jobs',
        'speaking_result_ownership',
        'idempotency_records',
        'writing_practice_exercises',
        ...(environment === 'sandbox'
          ? ['writing_dev_provider', 'writing_practice_assignments']
          : []),
      ],
    },
  ]),
  // The Sandbox tier alone can read its assignments and holds the Writing Dev
  // credential (ADR-0244), so the Dev provider call is a Sandbox step.
  { environment: 'sandbox', name: 'writing_dev_provider', after: ['drain'] },
  {
    environment: 'sandbox',
    name: 'writing_practice_assignments',
    after: ['writing_dev_provider'],
    heldBy: 'writing_provider',
  },
  { environment: 'control_plane', name: 'writing_provider', after: [] },
  { environment: 'control_plane', name: 'speaking_provider', after: [] },
  { environment: 'control_plane', name: 'logs', after: [] },
  { environment: 'control_plane', name: 'backups', after: [] },
];

export type ErasureStepName = (typeof END_USER_ERASURE_STEPS)[number]['name'];

/** Held step name to the control-plane step whose completion lifts it. */
export const HELD_BY: Readonly<
  Partial<Record<ErasureStepName, ErasureStepName>>
> = Object.fromEntries(
  END_USER_ERASURE_STEPS.flatMap((step) =>
    step.heldBy === undefined ? [] : [[step.name, step.heldBy]],
  ),
);

/**
 * Same-environment predecessors per step, as the one graph the claim SQL
 * reads: a step is claimable only when every earlier step is completed.
 */
export const STEP_PREREQUISITES: Readonly<
  Partial<Record<ErasureStepName, readonly ErasureStepName[]>>
> = Object.fromEntries(
  END_USER_ERASURE_STEPS.map((step) => [step.name, step.after]),
);

interface StepState {
  readonly environment: ErasureEnvironment;
  readonly name: string;
  readonly status: ErasureStepStatus;
}

const RUNNABLE_STATUSES: readonly ErasureStepStatus[] = [
  'pending',
  'running',
  'unresolved',
  'held',
];

function isCompleted(steps: readonly StepState[], name: string): boolean {
  return steps.some(
    (step) => step.name === name && step.status === 'completed',
  );
}

/**
 * Steps this environment may execute now. Order follows the graph, so a caller
 * that takes the first result walks the steps in dependency order.
 */
export function runnableSteps(
  steps: readonly StepState[],
  environment: ErasureEnvironment,
): readonly string[] {
  return END_USER_ERASURE_STEPS.filter(
    (definition) =>
      definition.environment === environment &&
      (definition.heldBy === undefined ||
        isCompleted(steps, definition.heldBy)) &&
      definition.after.every((predecessor) =>
        isCompleted(steps, predecessor),
      ) &&
      steps.some(
        (step) =>
          step.environment === environment &&
          step.name === definition.name &&
          RUNNABLE_STATUSES.includes(step.status),
      ),
  ).map((definition) => definition.name);
}

export function workflowStatusFor(
  statuses: readonly ErasureStepStatus[],
): WorkflowStatus {
  if (statuses.every((status) => status === 'completed')) return 'completed';
  // A held step is waiting on retention or another environment, which the
  // sweep re-evaluates; unresolved and action_required need a human. Only
  // all-completed releases the workflow (#2259 D5).
  if (
    statuses.some(
      (status) => status === 'unresolved' || status === 'action_required',
    )
  ) {
    return 'action_required';
  }
  return 'in_progress';
}
