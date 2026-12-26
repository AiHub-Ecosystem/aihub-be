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

export type ErasureStepName =
  | 'drain'
  | 'writing_chart_uploads'
  | 'speaking_audio'
  | 'speaking_grading_jobs'
  | 'speaking_result_ownership'
  | 'idempotency_records'
  | 'writing_practice_attempts'
  | 'writing_practice_grades'
  | 'writing_embed_sessions'
  | 'writing_practice_exercises'
  | 'usage_records'
  | 'writing_dev_provider'
  | 'writing_practice_assignments'
  | 'writing_provider'
  | 'speaking_provider'
  | 'logs'
  | 'backups';

export interface StepDefinition {
  readonly environment: ErasureEnvironment;
  readonly name: ErasureStepName;
  /** Same-environment predecessors. */
  readonly after: readonly ErasureStepName[];
  /** Control-plane step whose completion lifts this hold. */
  readonly heldBy?: ErasureStepName;
}

const RUNTIME = ['production', 'sandbox'] as const;

export const END_USER_ERASURE_STEPS = [
  ...RUNTIME.flatMap(
    (environment) =>
      [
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
        // Attempts and grades delete in bounded batches before the exercise
        // cascade; a crash between batches leaves rows the next sweep finds.
        {
          environment,
          name: 'writing_practice_attempts',
          after: ['drain'],
        },
        {
          environment,
          name: 'writing_practice_grades',
          after: ['writing_practice_attempts'],
        },
        {
          environment,
          name: 'writing_embed_sessions',
          after: ['drain'],
        },
        {
          environment,
          name: 'writing_practice_exercises',
          after: ['writing_practice_grades', 'writing_embed_sessions'],
        },
        {
          environment,
          name: 'usage_records',
          after: [
            'idempotency_records',
            'writing_practice_exercises',
            'writing_practice_attempts',
            'writing_practice_grades',
            'writing_embed_sessions',
            'writing_chart_uploads',
            'speaking_audio',
            // Not the assignments: they wait for the Writing provider, which
            // needs no usage data (ADR-0231 D5).
            ...(environment === 'sandbox'
              ? (['writing_dev_provider'] as const)
              : []),
          ],
        },
      ] satisfies StepDefinition[],
  ),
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
] as const satisfies readonly StepDefinition[];

/** Held step name to the control-plane step whose completion lifts it. */
export const HELD_BY: Readonly<
  Partial<Record<ErasureStepName, ErasureStepName>>
> = Object.fromEntries(
  END_USER_ERASURE_STEPS.flatMap((step) =>
    'heldBy' in step ? [[step.name, step.heldBy]] : [],
  ),
);

/**
 * Predecessors per environment and step, as the one graph the claim SQL
 * reads: a step is claimable only when every earlier step in its environment
 * is completed.
 */
export const STEP_PREREQUISITES: Readonly<
  Partial<
    Record<
      ErasureEnvironment,
      Partial<Record<ErasureStepName, readonly ErasureStepName[]>>
    >
  >
> = Object.fromEntries(
  (['production', 'sandbox', 'control_plane'] as const).map((environment) => [
    environment,
    Object.fromEntries(
      END_USER_ERASURE_STEPS.filter(
        (step) => step.environment === environment,
      ).map((step) => [step.name, step.after]),
    ),
  ]),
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

/** A step counts once it completed in the environment being evaluated. */
function isCompleted(
  steps: readonly StepState[],
  name: string,
  environment: ErasureEnvironment,
): boolean {
  return steps.some(
    (step) =>
      step.environment === environment &&
      step.name === name &&
      step.status === 'completed',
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
  return END_USER_ERASURE_STEPS.filter((definition) => {
    const heldBy = HELD_BY[definition.name];
    return (
      definition.environment === environment &&
      (heldBy === undefined || isCompleted(steps, heldBy, 'control_plane')) &&
      definition.after.every((predecessor) =>
        isCompleted(steps, predecessor, environment),
      ) &&
      steps.some(
        (step) =>
          step.environment === environment &&
          step.name === definition.name &&
          RUNNABLE_STATUSES.includes(step.status),
      )
    );
  }).map((definition) => definition.name);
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
