import type {
  OperationEnvironment,
  OperationSuspensionSnapshot,
  SetOperationSuspensionInput,
} from '@/modules/gateway/public/graded-pipeline';
import { runOperationSuspensionCommand } from './operation-suspension';

const operation = 'writing.v2.micro-exercises.grade';

function harness(counts: Partial<Record<OperationEnvironment, number[]>> = {}) {
  const states = new Map<OperationEnvironment, OperationSuspensionSnapshot>([
    ['production', { suspended: false, revision: 0n }],
    ['sandbox', { suspended: false, revision: 0n }],
  ]);
  const setSuspension = jest.fn(async (input: SetOperationSuspensionInput) => {
    const snapshots = input.environments.map((environment) => {
      const previous = states.get(environment) ?? {
        suspended: false,
        revision: 0n,
      };
      const snapshot = {
        suspended: input.suspended,
        revision: previous.revision + 1n,
      };
      states.set(environment, snapshot);
      return { environment, snapshot };
    });
    return { kind: 'changed' as const, snapshots };
  });
  const getSnapshot = jest.fn(
    async (_operation: string, environment: OperationEnvironment) =>
      states.get(environment) ?? { suspended: false, revision: 0n },
  );
  const getPotentiallySendingCount = jest.fn(
    async (_operation: string, environment: OperationEnvironment) =>
      counts[environment]?.shift() ?? 0,
  );
  const repository = {
    setSuspension,
    getSnapshot,
    getPotentiallySendingCount,
    close: jest.fn(async () => undefined),
  };
  return { repository, states, getSnapshot, getPotentiallySendingCount };
}

function cliInput(
  repository: ReturnType<typeof harness>['repository'],
  overrides: Partial<Parameters<typeof runOperationSuspensionCommand>[0]> = {},
) {
  let clock = 0;
  return {
    controlPlaneDatabaseUrl: 'postgresql://control-plane',
    operation,
    environment: 'both' as const,
    suspended: true,
    actorUsername: 'aihub-ops-alice',
    reason: 'Provider incident',
    repository,
    timeoutMs: 100,
    pollIntervalMs: 50,
    now: () => clock,
    sleep: async (milliseconds: number) => {
      clock += milliseconds;
    },
    emit: jest.fn(),
    ...overrides,
  };
}

describe('Operation suspension CLI', () => {
  it('confirms only after all selected environments drain and state revisions match', async () => {
    const subject = harness({ production: [1, 0], sandbox: [0, 0] });
    const input = cliInput(subject.repository);

    await expect(runOperationSuspensionCommand(input)).resolves.toBe(
      'confirmed',
    );

    expect(subject.repository.setSuspension).toHaveBeenCalledWith(
      expect.objectContaining({
        operation,
        environments: ['production', 'sandbox'],
        suspended: true,
        reason: 'Provider incident',
        actorUsername: 'aihub-ops-alice',
      }),
    );
    expect(subject.getPotentiallySendingCount).toHaveBeenCalledTimes(4);
    expect(subject.getSnapshot).toHaveBeenCalledTimes(6);
  });

  it('leaves suspension committed and returns unconfirmed at the deadline', async () => {
    const subject = harness({ production: [1, 1, 1], sandbox: [0, 0, 0] });

    await expect(
      runOperationSuspensionCommand(cliInput(subject.repository)),
    ).resolves.toBe('unconfirmed');

    expect(subject.states.get('production')).toEqual({
      suspended: true,
      revision: 1n,
    });
    expect(subject.repository.close).toHaveBeenCalledTimes(1);
  });

  it('reports a newer state change as superseding the pending confirmation', async () => {
    const subject = harness();
    subject.getSnapshot.mockImplementation(async () => ({
      suspended: false,
      revision: 2n,
    }));

    await expect(
      runOperationSuspensionCommand(cliInput(subject.repository)),
    ).resolves.toBe('superseded');
  });

  it('keeps a suspension unconfirmed when drain evidence is unreadable', async () => {
    const subject = harness();
    subject.getPotentiallySendingCount.mockRejectedValue(
      new Error('database unavailable'),
    );

    await expect(
      runOperationSuspensionCommand(cliInput(subject.repository)),
    ).resolves.toBe('unconfirmed');
    expect(subject.getSnapshot).toHaveBeenCalledTimes(2);
  });

  it('resumes without needing runtime drain databases', async () => {
    const subject = harness();
    const input = cliInput(subject.repository, {
      suspended: false,
      environment: 'sandbox',
    });

    await expect(runOperationSuspensionCommand(input)).resolves.toBe('resumed');

    expect(subject.repository.setSuspension).toHaveBeenCalledWith(
      expect.objectContaining({
        environments: ['sandbox'],
        suspended: false,
      }),
    );
    expect(subject.getPotentiallySendingCount).not.toHaveBeenCalled();
  });

  it('rejects non-model operations before opening a repository', async () => {
    const emit = jest.fn();

    await expect(
      runOperationSuspensionCommand({
        controlPlaneDatabaseUrl: 'postgresql://control-plane',
        operation: 'speaking.v2.response-get',
        environment: 'both',
        suspended: true,
        actorUsername: 'aihub-ops-alice',
        reason: 'Provider incident',
        repository: harness().repository,
        emit,
      }),
    ).resolves.toBe('invalid_operation');
    expect(emit).toHaveBeenCalledWith(
      'Operation must be an exact model-metered Operation ID.',
    );
  });
});
