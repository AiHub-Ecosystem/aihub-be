import { generateRequestId } from '@/common/request-context/request-id';

export interface OperatorCommandContext {
  readonly requestId: string;
  readonly occurredAt: Date;
}

export interface OperatorCommandResult<Result> {
  readonly context: OperatorCommandContext;
  readonly result: Result;
}

/**
 * Cleanup failed after the command itself settled (#2294). Carries the
 * durable result so the outcome stays distinguishable from cleanup status;
 * `cleanupFailures` holds bounded labels only, never driver error text.
 */
export class OperatorCleanupError<Result = unknown> extends Error {
  readonly context: OperatorCommandContext;
  readonly result: Result;
  readonly cleanupFailures: readonly string[];

  constructor(
    context: OperatorCommandContext,
    result: Result,
    cleanupFailures: readonly string[],
  ) {
    super(`operator command cleanup failed: ${cleanupFailures.join(', ')}`);
    this.name = 'OperatorCleanupError';
    this.context = context;
    this.result = result;
    this.cleanupFailures = cleanupFailures;
  }
}

const STORAGE_CLOSE_FAILURE = 'storage close failed';
const REPOSITORY_CLOSE_FAILURE = 'repository close failed';

/** Records bounded cleanup labels on the primary error without replacing it. */
function withCleanupFailures(
  error: unknown,
  cleanupFailures: readonly string[],
): unknown {
  if (cleanupFailures.length === 0) return error;
  if (
    error !== null &&
    (typeof error === 'object' || typeof error === 'function')
  ) {
    try {
      Object.assign(error, { cleanupFailures: [...cleanupFailures] });
    } catch {
      // A frozen error is thrown unchanged rather than replaced.
    }
    return error;
  }
  return error;
}

export async function runOperatorCommand<
  Repository extends { close(): Promise<void> },
  Result,
>(
  repository: Repository,
  now: (() => Date) | undefined,
  operation: (context: OperatorCommandContext) => Promise<Result>,
  closable?: { close(): Promise<void> },
): Promise<OperatorCommandResult<Result>> {
  let storageClosed = false;
  let context: OperatorCommandContext | undefined;
  let result: Result | undefined;
  let primaryError: unknown;
  let hasPrimaryError = false;
  const cleanupFailures: string[] = [];
  try {
    const clock = now ?? (() => new Date());
    context = {
      requestId: generateRequestId(),
      occurredAt: clock(),
    };
    result = await operation(context);
    // Storage owns its S3Client keep-alive agents; destroy runs here on
    // success and in the cleanup below on failure, so a failing operation
    // cannot leak sockets into the next cron run of the same process
    // (#1523). The destroy error on success is the command's own error.
    if (closable !== undefined) {
      try {
        await closable.close();
        storageClosed = true;
      } catch (error) {
        primaryError = error;
        hasPrimaryError = true;
      }
    }
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  }

  // Cleanup is attempted exactly once per owned resource (#2294). A cleanup
  // failure never replaces the primary error; it is recorded as a bounded
  // label on it, or surfaces as an OperatorCleanupError after a success.
  if (closable !== undefined && !storageClosed) {
    try {
      await closable.close();
    } catch {
      cleanupFailures.push(STORAGE_CLOSE_FAILURE);
    }
  }
  try {
    await repository.close();
  } catch {
    cleanupFailures.push(REPOSITORY_CLOSE_FAILURE);
  }

  if (hasPrimaryError) {
    throw withCleanupFailures(primaryError, cleanupFailures);
  }
  const completedContext = context as OperatorCommandContext;
  if (cleanupFailures.length > 0) {
    throw new OperatorCleanupError(
      completedContext,
      result as Result,
      cleanupFailures,
    );
  }
  return { context: completedContext, result: result as Result };
}
