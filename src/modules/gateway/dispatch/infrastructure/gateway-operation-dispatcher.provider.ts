import { internalError } from '@/common/errors/app-error';
import { Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import type { OperationId } from '@/catalog/operations/operation-id';
import { appConfig } from '@/config/runtime-configuration';
import type { DownstreamAdapterFor } from '@/downstream/downstream-adapter';
import { speakingGradingJsonAdapter } from '@/downstream/speaking/speaking-grading-json.adapter';
import { speakingGradingAdapter } from '@/downstream/speaking/speaking-grading.adapter';
import {
  speakingV2PartGetAdapter,
  speakingV2PartGradingAdapter,
  speakingV2QuestionGradingAdapter,
  speakingV2ResponseGetAdapter,
  speakingV2TestGetAdapter,
  speakingV2TestGradingAdapter,
} from '@/downstream/speaking/speaking-v2.adapters';
import { task1GradeAdapter } from '@/downstream/writing/task1-grade.adapter';
import { task2GradeAdapter } from '@/downstream/writing/task2-grade.adapter';
import {
  writingV3Task1GradeAdapter,
  writingV3Task2GradeAdapter,
} from '@/downstream/writing/v3/writing-v3-grade.adapters';
import {
  createLongWritingExerciseAdapter,
  createMicroExerciseAdapter,
  createPracticeSessionExerciseAdapter,
  gradeMicroExerciseAdapter,
  gradeStoredExerciseAdapter,
} from '@/downstream/writing/writing-micro-exercises.adapters';
import type {
  OperationSuspensionPort,
  OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/admission/application/operation-suspension.port';
import type {
  CapacityRefusalRecorder,
  ProcessPressurePort,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { SandboxAdmission } from '@/modules/gateway/admission/application/sandbox-admission';
import type {
  SandboxDispatchBudgetPort,
  TrialDispatchAuthorization,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { GuardedOperationDispatcher } from '@/modules/gateway/dispatch/application/dispatcher/guarded-operation-dispatcher';
import type { OperationDispatcherPort } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import { DispatchAttemptPolicy } from '@/modules/gateway/dispatch/application/policy/dispatch-attempt-policy';
import type { DownstreamRetryBudgetPort } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import type { WritingPracticeRoutingPort } from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import { ConfiguredTokenIssuer } from '@/modules/gateway/dispatch/infrastructure/configured-token-issuer';
import {
  DISPATCHER_LOG_CONTEXT,
  HttpOperationTransport,
} from '@/modules/gateway/dispatch/infrastructure/dispatcher/http-operation-dispatcher';
import type { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { metricsDispatchObserver } from '@/modules/gateway/dispatch/infrastructure/metrics-dispatch-observer';
import type { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import type { DispatchAttemptRecordPort } from '@/modules/metering/public/dispatch-attempts';
import type { RuntimeSecretProvider } from '@/modules/secrets/application/runtime-secret-provider.port';

/** The one production adapter registry, consumed by `OPERATION_DISPATCHER`. */
export const PRODUCTION_ADAPTERS = [
  task1GradeAdapter,
  task2GradeAdapter,
  writingV3Task1GradeAdapter,
  writingV3Task2GradeAdapter,
  createMicroExerciseAdapter,
  createPracticeSessionExerciseAdapter,
  createLongWritingExerciseAdapter,
  gradeMicroExerciseAdapter,
  gradeStoredExerciseAdapter,
  speakingGradingAdapter,
  speakingGradingJsonAdapter,
  speakingV2QuestionGradingAdapter,
  speakingV2PartGradingAdapter,
  speakingV2TestGradingAdapter,
  speakingV2ResponseGetAdapter,
  speakingV2PartGetAdapter,
  speakingV2TestGetAdapter,
] satisfies readonly DownstreamAdapterFor<OperationId>[];

export function createGuardedOperationDispatcher(
  httpClient: DownstreamHttpClient,
  tokenIssuer: ConfiguredTokenIssuer,
  dispatchAttempts: DispatchAttemptRecordPort,
  sandboxBudget: SandboxDispatchBudgetPort,
  retryBudget: DownstreamRetryBudgetPort,
  circuitBreakers: DownstreamCircuitBreakers,
  configuration: ConfigType<typeof appConfig>,
  secretProvider: RuntimeSecretProvider,
  writingPracticeRouting: WritingPracticeRoutingPort,
  authorizeTrial: TrialDispatchAuthorization | undefined,
  operationSuspension: OperationSuspensionPort,
  recordSuspensionRefusal: OperationSuspensionRefusalRecorder,
  pressure: ProcessPressurePort,
  recordCapacityRefusal: CapacityRefusalRecorder,
): OperationDispatcherPort {
  if (
    configuration.AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID !== undefined &&
    !authorizeTrial
  )
    throw internalError('Sandbox trial authorization is not configured');
  const logger = new Logger(DISPATCHER_LOG_CONTEXT);
  const warn = (event: string): void => logger.warn({ event });
  const previewOrganizations =
    configuration.AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_IDS ??
    configuration.AIHUB_SANDBOX_WRITING_PRACTICE_ORGANIZATION_ID;
  const secrets = secretProvider.getSnapshot();
  const previewCredential =
    configuration.AIHUB_SANDBOX_WRITING_PRACTICE_USE_STANDARD_TOKEN
      ? secrets.aiWriting.token
      : secrets.writingPracticePreviewToken;
  if (
    configuration.AIHUB_SANDBOX_WRITING_PRACTICE_URL !== undefined &&
    previewCredential === undefined
  ) {
    throw internalError('Writing practice preview credential is missing');
  }
  const transport = new HttpOperationTransport(
    httpClient,
    tokenIssuer,
    PRODUCTION_ADAPTERS,
    circuitBreakers,
    undefined,
    {
      organizationIds: new Set(previewOrganizations?.split(',')),
      routing: writingPracticeRouting,
      ...(configuration.AIHUB_SANDBOX_WRITING_PRACTICE_URL !== undefined &&
      previewCredential !== undefined
        ? {
            previewTokenIssuer: new ConfiguredTokenIssuer(previewCredential),
          }
        : {}),
    },
  );
  const policy = new DispatchAttemptPolicy(
    retryBudget,
    (error) => transport.isRetryablePreSendConnectionFailure(error),
    (operation, reason) =>
      metricsDispatchObserver.downstreamRetryEvent(operation, reason),
    Math.random,
  );
  return new GuardedOperationDispatcher(
    transport,
    dispatchAttempts,
    new SandboxAdmission(sandboxBudget, warn),
    metricsDispatchObserver,
    warn,
    policy,
    authorizeTrial,
    operationSuspension,
    recordSuspensionRefusal,
    pressure,
    recordCapacityRefusal,
  );
}
