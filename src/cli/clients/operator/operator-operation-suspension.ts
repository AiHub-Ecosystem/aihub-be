import type { OperationId } from '@/catalog/operations/operation-id';
import { createOperatorIdentityClient } from '@/cli/clients/operator/operator-identity-client';
import { createOperatorMeteringClient } from '@/cli/clients/operator/operator-metering-client';
import { internalError } from '@/common/errors/app-error';
import { PostgresOperationSuspension } from '@/modules/gateway/admission/infrastructure/operation-suspension/postgres-operation-suspension';
import type {
  OperationEnvironment,
  OperationSuspensionOperatorPort,
} from '@/modules/gateway/public/graded-pipeline';
import type { DispatchAttemptDrainPort } from '@/modules/metering/public/dispatch-attempts';
import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';

export type OperatorOperationSuspensionClient =
  OperationSuspensionOperatorPort &
    DispatchAttemptDrainPort & { close(): Promise<void> };

export async function createOperatorOperationSuspensionClient(
  controlPlaneDatabaseUrl: string,
  runtimeDatabaseUrls?: Partial<Record<OperationEnvironment, string>>,
): Promise<OperatorOperationSuspensionClient> {
  const controlPlane = await createOperatorIdentityClient(
    controlPlaneDatabaseUrl,
  );
  const suspension = new PostgresOperationSuspension(controlPlane);
  const runtimeClients = new Map<
    string,
    Awaited<ReturnType<typeof createOperatorMeteringClient>>
  >();
  const attemptRepositories = new Map<
    OperationEnvironment,
    PostgresDispatchAttemptRepository
  >();

  try {
    for (const environment of ['production', 'sandbox'] as const) {
      const databaseUrl = runtimeDatabaseUrls?.[environment];
      if (databaseUrl === undefined) continue;
      let client = runtimeClients.get(databaseUrl);
      if (client === undefined) {
        client = await createOperatorMeteringClient(databaseUrl);
        runtimeClients.set(databaseUrl, client);
      }
      attemptRepositories.set(
        environment,
        new PostgresDispatchAttemptRepository(client),
      );
    }
  } catch (error) {
    await Promise.all([
      ...[...runtimeClients.values()].map(async (client) =>
        client.close().catch(() => undefined),
      ),
      controlPlane.close().catch(() => undefined),
    ]);
    throw error;
  }

  return {
    setSuspension: async (input) => suspension.setSuspension(input),
    getSnapshot: async (operation, environment) =>
      suspension.getSnapshot(operation, environment),
    getPotentiallySendingCount: async (
      operation: OperationId,
      environment: OperationEnvironment,
    ) => {
      const repository = attemptRepositories.get(environment);
      if (repository === undefined) {
        throw internalError(
          `runtime database for ${environment} is unavailable`,
        );
      }
      return repository.getPotentiallySendingCount(operation, environment);
    },
    close: async () => {
      await Promise.all([
        ...[...runtimeClients.values()].map(async (client) => client.close()),
        controlPlane.close(),
      ]);
    },
  };
}
