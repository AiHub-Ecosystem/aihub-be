import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import type { ErasureStepName } from '@/modules/privacy/domain/end-user-erasure-steps';
import type { EndUserErasureStepExecutors } from './end-user-erasure-step-executors';
import type { StepClaim, StepOutcome } from './end-user-erasure.port';
import { RunEndUserErasureSweep } from './run-end-user-erasure-sweep';

/** A complete executor map; a test overrides only the steps it drives. */
function executors(
  overrides: Partial<Record<ErasureStepName, () => Promise<StepOutcome>>> = {},
): EndUserErasureStepExecutors {
  const noop = async (): Promise<StepOutcome> => ({ kind: 'held' });
  return {
    backups: noop,
    drain: noop,
    idempotency_records: noop,
    logs: noop,
    speaking_audio: noop,
    speaking_grading_jobs: noop,
    speaking_provider: noop,
    speaking_result_ownership: noop,
    usage_records: noop,
    writing_chart_uploads: noop,
    writing_dev_provider: noop,
    writing_practice_assignments: noop,
    writing_practice_attempts: noop,
    writing_practice_exercises: noop,
    writing_practice_grades: noop,
    writing_provider: noop,
    ...overrides,
  };
}

function claim(name: ErasureStepName, token = '1'): StepClaim {
  return {
    operationId: 'eue_1',
    environment: 'production',
    stepName: name,
    claimToken: token,
    subject: { organizationId: 'org_acme', endUserId: 'learner-1' },
    fenceStartedAt: new Date('2026-12-15T12:00:00Z'),
    cursor: undefined,
    attempts: 1,
  };
}

describe('RunEndUserErasureSweep', () => {
  it('executes claimed steps in graph order and records each outcome', async () => {
    const claims = [claim('drain'), claim('writing_chart_uploads')];
    const recorded: Array<{ name: string; outcome: StepOutcome }> = [];
    const executed: string[] = [];
    const sweep = new RunEndUserErasureSweep(
      {
        claim: async () => claims,
        record: async (item, outcome) => {
          recorded.push({ name: item.stepName, outcome });
          return true;
        },
      },
      executors({
        drain: async () => {
          executed.push('drain');
          return { kind: 'completed', evidence: {} };
        },
        writing_chart_uploads: async () => {
          executed.push('writing_chart_uploads');
          return { kind: 'completed', evidence: {} };
        },
      }),
    );

    await expect(sweep.run('production', 'worker', 5)).resolves.toEqual({
      claimed: 2,
      recorded: 2,
      batches: [
        {
          environment: 'production',
          stepName: 'drain',
          status: 'completed',
          batch: {},
        },
        {
          environment: 'production',
          stepName: 'writing_chart_uploads',
          status: 'completed',
          batch: {},
        },
      ],
    });
    expect(executed).toEqual(['drain', 'writing_chart_uploads']);
    expect(recorded.map(({ name }) => name)).toEqual([
      'drain',
      'writing_chart_uploads',
    ]);
  });

  it('leaves a held step for the next sweep and does not run its dependants', async () => {
    const recorded: StepOutcome[] = [];
    const sweep = new RunEndUserErasureSweep(
      {
        claim: async () => [claim('speaking_grading_jobs')],
        record: async (_item, outcome) => {
          recorded.push(outcome);
          return true;
        },
      },
      executors({
        speaking_grading_jobs: async () => ({ kind: 'held' }),
      }),
    );

    await sweep.run('production', 'worker', 5);
    expect(recorded).toEqual([{ kind: 'held' }]);
  });

  it('passes unresolved retry timing through and ignores a stale claim result', async () => {
    const notBefore = new Date('2026-12-15T12:05:00Z');
    const outcomes: StepOutcome[] = [];
    const sweep = new RunEndUserErasureSweep(
      {
        claim: async () => [claim('drain')],
        record: async (_item, outcome) => {
          outcomes.push(outcome);
          return false;
        },
      },
      executors({
        drain: async () => ({
          kind: 'unresolved',
          errorCode: 'database_unavailable',
          notBefore,
        }),
      }),
    );

    await expect(sweep.run('production', 'worker', 5)).resolves.toEqual({
      claimed: 1,
      recorded: 0,
    });
    expect(outcomes).toEqual([
      { kind: 'unresolved', errorCode: 'database_unavailable', notBefore },
    ]);
  });

  it('records a thrown step as unresolved and continues with the next', async () => {
    const outcomes: StepOutcome[] = [];
    const executed: string[] = [];
    const sweep = new RunEndUserErasureSweep(
      {
        claim: async () => [claim('drain'), claim('idempotency_records')],
        record: async (_item, outcome) => {
          outcomes.push(outcome);
          return true;
        },
      },
      executors({
        drain: async () => {
          executed.push('drain');
          throw new Error('database down');
        },
        idempotency_records: async () => {
          executed.push('idempotency_records');
          return { kind: 'completed', evidence: {} };
        },
      }),
    );

    await expect(sweep.run('production', 'worker', 5)).resolves.toEqual({
      claimed: 2,
      recorded: 2,
      batches: [
        {
          environment: 'production',
          stepName: 'idempotency_records',
          status: 'completed',
          batch: {},
        },
      ],
    });
    expect(executed).toEqual(['drain', 'idempotency_records']);
    expect(outcomes).toEqual([
      { kind: 'unresolved', errorCode: 'step_failed' },
      { kind: 'completed', evidence: {} },
    ]);
  });

  it('names a database outage, and nothing else, as database_unavailable', async () => {
    const outcomes: StepOutcome[] = [];
    const sweep = new RunEndUserErasureSweep(
      {
        claim: async () => [claim('drain')],
        record: async (_item, outcome) => {
          outcomes.push(outcome);
          return true;
        },
      },
      executors({
        drain: async () => {
          throw databaseUnavailableError();
        },
      }),
    );

    await sweep.run('production', 'worker', 5);
    expect(outcomes).toEqual([
      { kind: 'unresolved', errorCode: 'database_unavailable' },
    ]);
  });

  it('reports each recorded batch with its counts and no other evidence field', async () => {
    const sweep = new RunEndUserErasureSweep(
      {
        claim: async () => [claim('idempotency_records')],
        record: async () => true,
      },
      executors({
        idempotency_records: async () => ({
          kind: 'progress',
          evidence: { erased: 2, pending: 3, checked_at: 'now' },
        }),
      }),
    );

    await expect(sweep.run('production', 'worker', 5)).resolves.toEqual({
      claimed: 1,
      recorded: 1,
      batches: [
        {
          environment: 'production',
          stepName: 'idempotency_records',
          status: 'progress',
          batch: { erased: 2, pending: 3 },
        },
      ],
    });
  });
});
