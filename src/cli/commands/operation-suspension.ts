import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type { OperationId } from '@/catalog/operations/operation-id';
import { createOperatorOperationSuspensionClient } from '@/cli/clients/operator/operator-operation-suspension';
import { internalError } from '@/common/errors/app-error';
import { generateRequestId } from '@/common/request-context/request-id';
import type {
  OperationEnvironment,
  OperationEnvironmentSelection,
  OperationSuspensionOperatorPort,
  SetOperationSuspensionResult,
} from '@/modules/gateway/public/graded-pipeline';
import type { DispatchAttemptDrainPort } from '@/modules/metering/public/dispatch-attempts';

const DRAIN_TIMEOUT_MS = 360_000;
const DRAIN_POLL_INTERVAL_MS = 250;

export type OperationSuspensionCommandRepository =
  OperationSuspensionOperatorPort &
    DispatchAttemptDrainPort & { close(): Promise<void> };

export interface OperationSuspensionCliInput {
  readonly controlPlaneDatabaseUrl: string;
  readonly runtimeDatabaseUrls?: Partial<Record<OperationEnvironment, string>>;
  readonly operation: string;
  readonly environment: OperationEnvironmentSelection;
  readonly suspended: boolean;
  readonly actorUsername: string;
  readonly reason: string;
  readonly repository?: OperationSuspensionCommandRepository;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly emit?: (line: string) => void;
}

export type OperationSuspensionCliOutcome =
  | 'confirmed'
  | 'resumed'
  | 'unchanged'
  | 'actor_invalid'
  | 'invalid_operation'
  | 'invalid_reason'
  | 'unconfirmed'
  | 'superseded';

export function isModelOperationId(value: string): value is OperationId {
  return (
    Object.hasOwn(OPERATION_CATALOG, value) &&
    OPERATION_CATALOG[value as OperationId].meteringMode === 'model'
  );
}

export async function runOperationSuspensionCommand(
  input: OperationSuspensionCliInput,
): Promise<OperationSuspensionCliOutcome> {
  const emit = input.emit ?? console.log;
  const reasonLength = input.reason.trim().length;
  if (!isModelOperationId(input.operation)) {
    emit('Operation must be an exact model-metered Operation ID.');
    return 'invalid_operation';
  }
  if (reasonLength < 1 || reasonLength > 500) {
    emit('Reason must contain between 1 and 500 characters.');
    return 'invalid_reason';
  }

  const environments = selectedEnvironments(input.environment);
  const repository =
    input.repository ??
    (await createOperatorOperationSuspensionClient(
      input.controlPlaneDatabaseUrl,
      input.suspended ? input.runtimeDatabaseUrls : undefined,
    ));
  const timeoutMs = input.timeoutMs ?? DRAIN_TIMEOUT_MS;
  const pollIntervalMs = input.pollIntervalMs ?? DRAIN_POLL_INTERVAL_MS;
  const now = input.now ?? Date.now;
  const sleep =
    input.sleep ??
    (async (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)));

  let result: SetOperationSuspensionResult;
  try {
    result = await repository.setSuspension({
      operation: input.operation as OperationId,
      environments,
      suspended: input.suspended,
      reason: input.reason.trim(),
      actorUsername: input.actorUsername,
      requestId: generateRequestId(),
      occurredAt: new Date(),
    });
  } catch (error) {
    await repository.close().catch(() => undefined);
    throw error;
  }

  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
    await repository.close();
    return result.kind;
  }

  if (!input.suspended) {
    emit(
      result.kind === 'changed'
        ? `Resumed ${input.operation} for ${input.environment}.`
        : `${input.operation} is already enabled for ${input.environment}; nothing was recorded.`,
    );
    await repository.close();
    return result.kind === 'changed' ? 'resumed' : 'unchanged';
  }

  let outcome: Awaited<ReturnType<typeof confirmSuspension>>;
  try {
    outcome = await confirmSuspension(
      input,
      result,
      repository,
      environments,
      emit,
      {
        timeoutMs,
        pollIntervalMs,
        now,
        sleep,
      },
    );
  } catch (error) {
    // Preserve the suspension error; a close failure must not replace it (#2294).
    await repository.close().catch(() => undefined);
    throw error;
  }
  await repository.close();
  return outcome;
}

interface DrainOptions {
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

async function confirmSuspension(
  input: OperationSuspensionCliInput,
  mutation: Exclude<SetOperationSuspensionResult, { kind: 'actor_invalid' }>,
  repository: OperationSuspensionCommandRepository,
  environments: readonly OperationEnvironment[],
  emit: (line: string) => void,
  options: DrainOptions,
): Promise<OperationSuspensionCliOutcome> {
  const revisions = new Map(
    mutation.snapshots.map(({ environment, snapshot }) => [
      environment,
      snapshot.revision,
    ]),
  );
  const deadline = options.now() + options.timeoutMs;
  let pending: readonly { environment: OperationEnvironment; count: number }[] =
    [];

  while (options.now() <= deadline) {
    let snapshots;
    try {
      snapshots = await readSnapshots(
        input.operation,
        repository,
        environments,
      );
    } catch {
      emit(
        `Suspension remains in effect for ${input.operation}; current state could not be verified. Rerun to reconcile.`,
      );
      return 'unconfirmed';
    }
    if (
      snapshots.some(
        ({ environment, snapshot }) =>
          !snapshot.suspended ||
          snapshot.revision !== revisions.get(environment),
      )
    ) {
      emit(
        `Suspension confirmation for ${input.operation} was superseded by a newer state change.`,
      );
      return 'superseded';
    }

    try {
      pending = await Promise.all(
        environments.map(async (environment) => ({
          environment,
          count: await repository.getPotentiallySendingCount(
            input.operation as OperationId,
            environment,
          ),
        })),
      );
      if (
        pending.some(({ count }) => !Number.isSafeInteger(count) || count < 0)
      ) {
        throw internalError('drain count is invalid');
      }
    } catch {
      emit(
        `Suspension remains in effect for ${input.operation}; drain could not be verified. Rerun to reconcile.`,
      );
      return 'unconfirmed';
    }

    if (pending.every(({ count }) => count === 0)) {
      try {
        snapshots = await readSnapshots(
          input.operation,
          repository,
          environments,
        );
      } catch {
        emit(
          `Suspension remains in effect for ${input.operation}; current state could not be verified. Rerun to reconcile.`,
        );
        return 'unconfirmed';
      }
      if (options.now() > deadline) break;
      if (
        snapshots.some(
          ({ environment, snapshot }) =>
            !snapshot.suspended ||
            snapshot.revision !== revisions.get(environment),
        )
      ) {
        emit(
          `Suspension confirmation for ${input.operation} was superseded by a newer state change.`,
        );
        return 'superseded';
      }
      emit(
        `Suspension confirmed for ${input.operation} in ${input.environment}.`,
      );
      return 'confirmed';
    }

    const remainingMs = deadline - options.now();
    if (remainingMs <= 0) break;
    try {
      await options.sleep(Math.min(options.pollIntervalMs, remainingMs));
    } catch {
      emit(
        `Suspension remains in effect for ${input.operation}; drain could not be verified. Rerun to reconcile.`,
      );
      return 'unconfirmed';
    }
  }

  const pendingSummary = pending
    .filter(({ count }) => count > 0)
    .map(({ environment, count }) => `${environment}=${count}`)
    .join(', ');
  emit(
    `Suspension remains in effect for ${input.operation}; drain was not confirmed before the deadline${pendingSummary ? ` (${pendingSummary})` : ''}. Rerun to reconcile.`,
  );
  return 'unconfirmed';
}

async function readSnapshots(
  operation: string,
  repository: OperationSuspensionCommandRepository,
  environments: readonly OperationEnvironment[],
): Promise<
  readonly {
    environment: OperationEnvironment;
    snapshot: Awaited<
      ReturnType<OperationSuspensionCommandRepository['getSnapshot']>
    >;
  }[]
> {
  return Promise.all(
    environments.map(async (environment) => ({
      environment,
      snapshot: await repository.getSnapshot(
        operation as OperationId,
        environment,
      ),
    })),
  );
}

function selectedEnvironments(
  environment: OperationEnvironmentSelection,
): OperationEnvironment[] {
  return environment === 'both' ? ['production', 'sandbox'] : [environment];
}
