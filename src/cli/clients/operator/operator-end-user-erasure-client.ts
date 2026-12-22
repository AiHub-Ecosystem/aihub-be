import { createCliSpeakingAudioAssetStorage } from '@/cli/clients/storage/speaking-audio-storage';
import { createCliWritingChartStorage } from '@/cli/clients/storage/writing-chart-storage';
import { PostgresOrganizationStatusRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-status.repository';
import {
  type EndUserErasureStepExecutors,
  type EndUserErasureStore,
  type EndUserErasureStoreSteps,
  endUserErasureStepExecutors,
} from '@/modules/privacy/public/end-user-erasure';
import { operatorErasureSteps } from './operator-end-user-erasure-steps';
import { operatorPostgresApplicationName } from './operator-postgres-application-name';
import { createOperatorSpeakingAudioClient } from './operator-speaking-audio-client';

export interface OperatorEndUserErasureClientInput {
  readonly controlPlaneDatabaseUrl: string;
  readonly runtimeDatabaseUrl: string;
  readonly runtimeScope: 'production' | 'sandbox';
}

export interface OperatorEndUserErasureClient {
  readonly store: EndUserErasureStore;
  readonly organizations: {
    isActive(organizationId: string): Promise<boolean>;
  };
  readonly steps: EndUserErasureStoreSteps;
  readonly executors: EndUserErasureStepExecutors;
  close(): Promise<void>;
}

/** Control-plane workflow state plus the runtime stores one tier can reach. */
export async function createOperatorEndUserErasureClient(
  input: OperatorEndUserErasureClientInput,
): Promise<OperatorEndUserErasureClient> {
  const [{ createOperatorPrismaClient }, repositoryModule, audioClient] =
    await Promise.all([
      import('@/modules/persistence/infrastructure/prisma-client'),
      import(
        '@/modules/privacy/infrastructure/postgres-end-user-erasure.repository'
      ),
      createOperatorSpeakingAudioClient(input.runtimeDatabaseUrl),
    ]);
  const controlPlane = createOperatorPrismaClient(
    'control-plane',
    input.controlPlaneDatabaseUrl,
    operatorPostgresApplicationName('control-plane'),
  );
  const runtime = createOperatorPrismaClient(
    'runtime',
    input.runtimeDatabaseUrl,
    operatorPostgresApplicationName('runtime'),
  );
  const store = new repositoryModule.PostgresEndUserErasureRepository(
    controlPlane.prisma,
  );
  const databaseNow = async (): Promise<Date> => await store.now();
  const { releaseSandboxDispatchReservations } = await import(
    '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget'
  );
  const erasureStepSet = operatorErasureSteps({
    runtime: runtime.prisma,
    chartStorage: () => createCliWritingChartStorage(input.runtimeScope),
    audioClient,
    audioStorage: () => createCliSpeakingAudioAssetStorage(),
    releaseSandboxDispatchReservations,
    databaseNow,
  });
  return {
    store,
    organizations: new PostgresOrganizationStatusRepository(
      controlPlane.prisma,
      async () => await controlPlane.close(),
    ),
    steps: erasureStepSet.steps,
    executors: endUserErasureStepExecutors(erasureStepSet.steps),
    close: async () => {
      await Promise.all([
        controlPlane.close(),
        runtime.close(),
        audioClient.close(),
        erasureStepSet.close(),
      ]);
    },
  };
}
