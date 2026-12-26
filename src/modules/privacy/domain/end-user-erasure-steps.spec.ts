import {
  END_USER_ERASURE_STEPS,
  type ErasureEnvironment,
  type ErasureStepStatus,
  runnableSteps,
  workflowStatusFor,
} from './end-user-erasure-steps';

interface StepState {
  readonly environment: ErasureEnvironment;
  readonly name: string;
  readonly status: ErasureStepStatus;
}

/** Every step completed except the names given, which stay pending. */
function withPending(open: readonly string[]): StepState[] {
  return END_USER_ERASURE_STEPS.map((step) => ({
    environment: step.environment,
    name: step.name,
    status: open.includes(step.name) ? 'pending' : 'completed',
  }));
}

describe('end-user erasure step graph', () => {
  it('starts each runtime environment with the drain', () => {
    const allPending = END_USER_ERASURE_STEPS.map((step) => ({
      ...step,
      status: 'pending' as const,
    }));

    expect(runnableSteps(allPending, 'production')).toEqual(['drain']);
    expect(runnableSteps(allPending, 'sandbox')).toEqual(['drain']);
  });

  it('runs result ownership only after the grading jobs', () => {
    const ready = withPending(['speaking_grading_jobs']);

    expect(runnableSteps(ready, 'production')).toEqual([
      'speaking_grading_jobs',
    ]);
  });

  it('holds jobs and ownership until the Speaking provider step completes', () => {
    const held = withPending(['speaking_grading_jobs']).map((step) =>
      step.name === 'speaking_provider'
        ? { ...step, status: 'action_required' as const }
        : step,
    );

    expect(runnableSteps(held, 'production')).toEqual([]);

    const released = held.map((step) =>
      step.name === 'speaking_provider'
        ? { ...step, status: 'completed' as const }
        : step,
    );
    expect(runnableSteps(released, 'production')).toEqual([
      'speaking_grading_jobs',
    ]);
  });

  it('runs usage last in each runtime environment', () => {
    const ready = withPending(['usage_records']);

    expect(runnableSteps(ready, 'production')).toEqual(['usage_records']);
    expect(runnableSteps(ready, 'sandbox')).toEqual(['usage_records']);
  });

  it('holds the Sandbox assignment erasure until the Writing provider confirms', () => {
    const sandbox = withPending([
      'writing_practice_assignments',
      'writing_provider',
    ]);

    expect(runnableSteps(sandbox, 'sandbox')).toEqual([]);
    const released = sandbox.map((step) =>
      step.name === 'writing_provider'
        ? { ...step, status: 'completed' as const }
        : step,
    );
    expect(runnableSteps(released, 'sandbox')).toEqual([
      'writing_practice_assignments',
    ]);
  });

  // Usage rows are not provider data, so a missing provider contract must not
  // keep the subject's ID on them (ADR-0231 D5).
  it('runs Sandbox usage while the assignment erasure waits for the provider', () => {
    const steps = withPending([
      'writing_practice_assignments',
      'writing_provider',
      'usage_records',
    ]);

    expect(runnableSteps(steps, 'sandbox')).toEqual(['usage_records']);
  });

  it('reports completed only when every step completed', () => {
    expect(
      workflowStatusFor(END_USER_ERASURE_STEPS.map(() => 'completed')),
    ).toBe('completed');
    expect(
      workflowStatusFor([
        'completed',
        'running',
        ...END_USER_ERASURE_STEPS.slice(2).map(() => 'completed' as const),
      ]),
    ).toBe('in_progress');
  });

  it('re-evaluates a held step while its predecessors remain unmet', () => {
    const held = withPending(['usage_records']).map((step) =>
      step.name === 'usage_records'
        ? { ...step, status: 'held' as const }
        : step,
    );

    expect(runnableSteps(held, 'production')).toEqual(['usage_records']);
    expect(workflowStatusFor(held.map((step) => step.status))).toBe(
      'in_progress',
    );
  });

  it('reads a held-by-retention step as waiting, not as needing a human', () => {
    const statuses = END_USER_ERASURE_STEPS.map(
      (step) =>
        (step.name === 'backups' ? 'held' : 'completed') as ErasureStepStatus,
    );

    expect(workflowStatusFor(statuses)).toBe('in_progress');
  });

  it('keeps a held step with an action-required holder unclaimed', () => {
    const held = withPending(['speaking_grading_jobs']).map((step) =>
      step.name === 'speaking_provider'
        ? { ...step, status: 'action_required' as const }
        : step.name === 'speaking_grading_jobs'
          ? { ...step, status: 'held' as const }
          : step,
    );

    expect(runnableSteps(held, 'production')).toEqual([]);
    expect(runnableSteps(held, 'sandbox')).toEqual([]);
  });

  it('does not let a Sandbox completion satisfy a Production predecessor', () => {
    const steps = withPending(['drain', 'writing_chart_uploads']).map((step) =>
      step.name === 'drain' && step.environment === 'sandbox'
        ? { ...step, status: 'completed' as const }
        : step,
    );

    expect(runnableSteps(steps, 'production')).not.toContain(
      'writing_chart_uploads',
    );
  });
});
