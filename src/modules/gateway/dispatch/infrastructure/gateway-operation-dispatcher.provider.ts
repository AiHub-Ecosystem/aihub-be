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
import { writingProgressInsightsAdapter } from '@/downstream/writing/progress-insights.adapter';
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
  createRetainedStandaloneMicroExerciseAdapter,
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

/**
 * The one production adapter registry, keyed by operation: a missing, extra or
 * duplicated operation is a compile error through the mapped type, so no
 * runtime assertion is needed. `satisfies` keeps each key's adapter type
 * correlated to that key's contract entry (#2260).
 */
type AdapterRegistry = {
  readonly [K in OperationId]: DownstreamAdapterFor<K>;
};

export const PRODUCTION_ADAPTERS = {
  'writing.task1.grade': task1GradeAdapter,
  'writing.task2.grade': task2GradeAdapter,
  'writing.v2.task1.grade': writingV3Task1GradeAdapter,
  'writing.v2.task2.grade': writingV3Task2GradeAdapter,
  'writing.v2.micro-exercises.create': createMicroExerciseAdapter,
  'writing.v2.standalone-micro-exercises.create':
    createRetainedStandaloneMicroExerciseAdapter,
  'writing.v2.practice-sessions.micro-exercises.create':
    createPracticeSessionExerciseAdapter,
  'writing.v2.long-writing-exercises.create': createLongWritingExerciseAdapter,
  'writing.v2.micro-exercises.grade': gradeMicroExerciseAdapter,
  'writing.practiceExercises.grades.create': gradeStoredExerciseAdapter,
  'writing.v2.progress-insights.get': writingProgressInsightsAdapter,
  'speaking.grading': speakingGradingAdapter,
  'speaking.grading-json': speakingGradingJsonAdapter,
  'speaking.v2.question-grading': speakingV2QuestionGradingAdapter,
  'speaking.v2.part-grading': speakingV2PartGradingAdapter,
  'speaking.v2.test-grading': speakingV2TestGradingAdapter,
  'speaking.v2.response-get': speakingV2ResponseGetAdapter,
  'speaking.v2.part-get': speakingV2PartGetAdapter,
  'speaking.v2.test-get': speakingV2TestGetAdapter,
} satisfies AdapterRegistry;

/** The registry in the array form the transport takes its lookup from. */
export const PRODUCTION_ADAPTER_LIST: readonly DownstreamAdapterFor<OperationId>[] =
  Object.values(PRODUCTION_ADAPTERS);

export function createGuardedOperationDispatcher(
  httpClient: DownstreamHttpClient,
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
    PRODUCTION_ADAPTER_LIST,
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
