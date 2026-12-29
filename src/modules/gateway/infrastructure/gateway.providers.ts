import { internalError } from '@/common/errors/app-error';
import type { Provider } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '@/config/runtime-configuration';
import {
  CONCURRENCY_LIMITER,
  type ConcurrencyLimiterPort,
} from '@/modules/gateway/admission/application/concurrency-limiter.port';
import {
  GRADED_ADMISSION,
  type GradedAdmissionPort,
} from '@/modules/gateway/admission/application/graded-admission.port';
import {
  OPERATION_SUSPENSION,
  OPERATION_SUSPENSION_REFUSAL_RECORDER,
  type OperationSuspensionPort,
  type OperationSuspensionRefusalRecorder,
} from '@/modules/gateway/admission/application/operation-suspension.port';
import {
  CAPACITY_REFUSAL_RECORDER,
  PROCESS_PRESSURE,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import {
  SANDBOX_DISPATCH_BUDGET,
  SANDBOX_TRIAL_DISPATCH_AUTHORIZATION,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import { SHEDDING_LEVEL } from '@/modules/gateway/admission/application/shedding/shedding-level.port';
import { recordOperationSuspensionRefusal } from '@/modules/gateway/admission/infrastructure/operation-suspension/operation-suspension-metrics';
import { PostgresOperationSuspension } from '@/modules/gateway/admission/infrastructure/operation-suspension/postgres-operation-suspension';
import { recordCapacityRefusal } from '@/modules/gateway/admission/infrastructure/process-pressure/capacity-refusal-metrics';
import {
  type ProcessPressureGovernor,
  createProcessPressureGovernor,
} from '@/modules/gateway/admission/infrastructure/process-pressure/process-pressure-governor';
import { RedisConcurrencyLimiter } from '@/modules/gateway/admission/infrastructure/redis-concurrency-limiter';
import { RedisGradedAdmission } from '@/modules/gateway/admission/infrastructure/redis-graded-admission';
import { RedisRateLimiter } from '@/modules/gateway/admission/infrastructure/redis-rate-limiter';
import { SheddingGovernorScheduler } from '@/modules/gateway/admission/infrastructure/shedding/shedding-governor.scheduler';
import { SheddingLevelStore } from '@/modules/gateway/admission/infrastructure/shedding/shedding-level.store';
import {
  OPERATION_DISPATCHER,
  type OperationDispatcherPort,
} from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import { INTERNAL_TOKEN_ISSUER } from '@/modules/gateway/dispatch/application/internal-token-issuer.port';
import {
  AI_SERVICE_RECOVERY_GATE,
  type AiServiceRecoveryGatePort,
} from '@/modules/gateway/dispatch/application/policy/ai-service-recovery-gate.port';
import { DOWNSTREAM_RETRY_BUDGET } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import {
  WRITING_PRACTICE_ROUTING,
  type WritingPracticeRoutingPort,
} from '@/modules/gateway/dispatch/application/writing-practice-routing.port';
import { ConfiguredTokenIssuer } from '@/modules/gateway/dispatch/infrastructure/configured-token-issuer';
import { createGuardedOperationDispatcher } from '@/modules/gateway/dispatch/infrastructure/gateway-operation-dispatcher.provider';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { PostgresWritingPracticeRouting } from '@/modules/gateway/dispatch/infrastructure/postgres-writing-practice-routing';
import { setBreakerRecoveryCoordinatorSource } from '@/modules/gateway/dispatch/infrastructure/protection/breaker-recovery-metrics';
import { DownstreamCircuitBreakers } from '@/modules/gateway/dispatch/infrastructure/protection/downstream-circuit-breakers';
import { RedisAiServiceRecoveryGate } from '@/modules/gateway/dispatch/infrastructure/protection/redis-ai-service-recovery-gate';
import { RedisDownstreamRetryBudget } from '@/modules/gateway/dispatch/infrastructure/protection/redis-downstream-retry-budget';
import {
  ADMISSION_GATE,
  type AdmissionGatePort,
  createAdmissionGate,
} from '@/modules/gateway/graded-request/application/admission-gate.port';
import { GradedPipelineEngine } from '@/modules/gateway/graded-request/application/graded-pipeline-engine';
import {
  GRADED_PIPELINE_ENGINE,
  type GradedPipelineEnginePort,
} from '@/modules/gateway/graded-request/application/graded-pipeline.port';
import { GradingOrchestrator } from '@/modules/gateway/graded-request/application/grading-orchestrator';
import {
  GRADING_ORCHESTRATOR,
  type GradingOrchestratorPort,
} from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import {
  OUTSTANDING_QUOTA_RESERVATIONS,
  OutstandingQuotaReservationRegistry,
  type OutstandingQuotaReservationsPort,
} from '@/modules/gateway/graded-request/application/outstanding-quota-reservations';
import {
  REDIS_GATEWAY_CLIENT,
  type RedisGatewayClient,
  RedisGatewayClientLifecycle,
  createRedisGatewayClient,
} from '@/modules/gateway/shared/infrastructure/redis-gateway.client';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyServicePort,
} from '@/modules/idempotency/application/idempotency-service.port';
import { DISPATCH_ATTEMPT_RECORD } from '@/modules/metering/public/dispatch-attempts';
import {
  QUOTA_COUNTER,
  type QuotaCounterPort,
} from '@/modules/metering/public/quota-counter';
import {
  METERING_FINALIZER,
  type MeteringFinalizerPort,
} from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import {
  CONTROL_PLANE_PRISMA_CLIENT,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';
import {
  RUNTIME_SECRET_PROVIDER,
  type RuntimeSecretProvider,
} from '@/modules/secrets/application/runtime-secret-provider.port';

import {
  GATEWAY_REDIS_READINESS,
  type GatewayRedisReadiness,
} from '@/modules/gateway/public/redis-readiness';

export { PRODUCTION_ADAPTERS } from '@/modules/gateway/dispatch/infrastructure/gateway-operation-dispatcher.provider';

export const GATEWAY_PROVIDERS: Provider[] = [
  {
    provide: REDIS_GATEWAY_CLIENT,
    inject: [RUNTIME_CONNECTION_CONFIGURATION],
    useFactory: (
      configuration: RuntimeConnectionConfigurationPort,
    ): RedisGatewayClient | undefined =>
      createRedisGatewayClient(configuration.redisUrl ?? ''),
  },
  RedisGatewayClientLifecycle,
  {
    provide: GATEWAY_REDIS_READINESS,
    inject: [REDIS_GATEWAY_CLIENT],
    useFactory: (
      client: RedisGatewayClient | undefined,
    ): GatewayRedisReadiness => ({
      async check() {
        if (client === undefined || (await client.ping()) !== 'PONG') {
          throw internalError('Redis is unavailable');
        }
      },
    }),
  },
  {
    provide: OPERATION_SUSPENSION,
    inject: [appConfig.KEY, CONTROL_PLANE_PRISMA_CLIENT],
    useFactory: (
      configuration: ConfigType<typeof appConfig>,
      controlPlane: PrismaClientHolder,
    ): OperationSuspensionPort =>
      configuration.NODE_ENV === 'test'
        ? { isSuspended: async () => false }
        : new PostgresOperationSuspension(controlPlane.prisma),
  },
  {
    provide: OPERATION_SUSPENSION_REFUSAL_RECORDER,
    useValue: recordOperationSuspensionRefusal,
  },
  {
    provide: AI_SERVICE_RECOVERY_GATE,
    inject: [RUNTIME_CONNECTION_CONFIGURATION],
    useFactory: (
      connections: RuntimeConnectionConfigurationPort,
    ): AiServiceRecoveryGatePort => {
      const gate = new RedisAiServiceRecoveryGate(
        connections.breakerRecoveryRedisUrl ?? '',
        connections.aiServiceRecoveryPhases,
      );
      setBreakerRecoveryCoordinatorSource(async () =>
        gate.readCoordinatorSnapshot(),
      );
      return gate;
    },
  },
  {
    provide: DownstreamHttpClient,
    useFactory: (
      secretProvider: RuntimeSecretProvider,
      configuration: ConfigType<typeof appConfig>,
      recoveryGate: AiServiceRecoveryGatePort,
    ): DownstreamHttpClient => {
      const secrets = secretProvider.getSnapshot();
      return new DownstreamHttpClient(
        {
          'ai-writing': configuration.DOWNSTREAM_AI_WRITING_URL ?? '',
          'ai-writing-practice-preview':
            configuration.AIHUB_SANDBOX_WRITING_PRACTICE_URL ?? '',
          'ai-speaking': configuration.DOWNSTREAM_AI_SPEAKING_URL ?? '',
        },
        undefined,
        {
          'ai-speaking': {
            'x-client-id': secrets.aiSpeaking.clientId,
            'x-secret-key': secrets.aiSpeaking.secretKey,
          },
        },
        undefined,
        undefined,
        recoveryGate,
      );
    },
    inject: [RUNTIME_SECRET_PROVIDER, appConfig.KEY, AI_SERVICE_RECOVERY_GATE],
  },
  {
    provide: INTERNAL_TOKEN_ISSUER,
    useFactory: (
      secretProvider: RuntimeSecretProvider,
    ): ConfiguredTokenIssuer =>
      new ConfiguredTokenIssuer(secretProvider.getSnapshot().aiWriting.token),
    inject: [RUNTIME_SECRET_PROVIDER],
  },
  {
    provide: RATE_LIMITER,
    useFactory: (client: RedisGatewayClient | undefined): RedisRateLimiter =>
      new RedisRateLimiter('', client),
    inject: [REDIS_GATEWAY_CLIENT],
  },
  {
    provide: SHEDDING_LEVEL,
    useFactory: (client: RedisGatewayClient | undefined): SheddingLevelStore =>
      new SheddingLevelStore(client),
    inject: [REDIS_GATEWAY_CLIENT],
  },
  {
    provide: SheddingGovernorScheduler,
    useFactory: (
      httpClient: DownstreamHttpClient,
      level: SheddingLevelStore,
    ): SheddingGovernorScheduler =>
      new SheddingGovernorScheduler(
        () => httpClient.concurrencySnapshot(),
        level,
      ),
    inject: [DownstreamHttpClient, SHEDDING_LEVEL],
  },
  {
    provide: GRADED_ADMISSION,
    useFactory: (
      client: RedisGatewayClient | undefined,
      quotaCounter: QuotaCounterPort,
    ): RedisGradedAdmission =>
      new RedisGradedAdmission(
        client,
        undefined,
        undefined,
        undefined,
        quotaCounter,
      ),
    inject: [REDIS_GATEWAY_CLIENT, QUOTA_COUNTER],
  },
  {
    provide: DOWNSTREAM_RETRY_BUDGET,
    useFactory: (client: RedisGatewayClient | undefined) => {
      // Keep retries off until #273 establishes each service's provider capacity.
      return new RedisDownstreamRetryBudget(client);
    },
    inject: [REDIS_GATEWAY_CLIENT],
  },
  {
    provide: CONCURRENCY_LIMITER,
    useFactory: (
      client: RedisGatewayClient | undefined,
      configuration: ConfigType<typeof appConfig>,
    ): ConcurrencyLimiterPort =>
      new RedisConcurrencyLimiter(client, undefined, Math.random, {
        organizationLimit:
          configuration.AIHUB_SANDBOX_ORGANIZATION_MAX_CONCURRENT,
        environmentLimit:
          configuration.AIHUB_SANDBOX_ENVIRONMENT_MAX_CONCURRENT,
      }),
    inject: [REDIS_GATEWAY_CLIENT, appConfig.KEY],
  },
  {
    provide: PROCESS_PRESSURE,
    useFactory: (
      configuration: ConfigType<typeof appConfig>,
    ): ProcessPressureGovernor =>
      createProcessPressureGovernor(
        {
          eventLoopEnterMs:
            configuration.AIHUB_PROCESS_PRESSURE_EVENT_LOOP_ENTER_MS,
          eventLoopExitMs:
            configuration.AIHUB_PROCESS_PRESSURE_EVENT_LOOP_EXIT_MS,
          eventLoopMinCpuCores:
            configuration.AIHUB_PROCESS_PRESSURE_EVENT_LOOP_MIN_CPU_CORES,
          heapEnterRatio: configuration.AIHUB_PROCESS_PRESSURE_HEAP_ENTER_RATIO,
          heapExitRatio: configuration.AIHUB_PROCESS_PRESSURE_HEAP_EXIT_RATIO,
          holdMs: configuration.AIHUB_PROCESS_PRESSURE_HOLD_MS,
        },
        configuration.AIHUB_PROCESS_PRESSURE_SAMPLE_MS,
        configuration.AIHUB_PROCESS_PRESSURE_COUNT_ONLY,
      ),
    inject: [appConfig.KEY],
  },
  {
    provide: CAPACITY_REFUSAL_RECORDER,
    useValue: recordCapacityRefusal,
  },
  {
    provide: DownstreamCircuitBreakers,
    useFactory: (
      recoveryGate: AiServiceRecoveryGatePort,
    ): DownstreamCircuitBreakers =>
      new DownstreamCircuitBreakers(undefined, recoveryGate),
    inject: [AI_SERVICE_RECOVERY_GATE],
  },
  {
    provide: WRITING_PRACTICE_ROUTING,
    useFactory: (runtime: PrismaClientHolder): WritingPracticeRoutingPort =>
      new PostgresWritingPracticeRouting(runtime.prisma),
    inject: [RUNTIME_PRISMA_CLIENT],
  },
  {
    provide: OPERATION_DISPATCHER,
    useFactory: createGuardedOperationDispatcher,
    inject: [
      DownstreamHttpClient,
      INTERNAL_TOKEN_ISSUER,
      DISPATCH_ATTEMPT_RECORD,
      SANDBOX_DISPATCH_BUDGET,
      DOWNSTREAM_RETRY_BUDGET,
      DownstreamCircuitBreakers,
      appConfig.KEY,
      RUNTIME_SECRET_PROVIDER,
      WRITING_PRACTICE_ROUTING,
      { token: SANDBOX_TRIAL_DISPATCH_AUTHORIZATION, optional: true },
      OPERATION_SUSPENSION,
      OPERATION_SUSPENSION_REFUSAL_RECORDER,
      PROCESS_PRESSURE,
      CAPACITY_REFUSAL_RECORDER,
    ],
  },
  {
    provide: GRADING_ORCHESTRATOR,
    useFactory: (
      dispatcher: OperationDispatcherPort,
      idempotency: IdempotencyServicePort,
    ): GradingOrchestrator => new GradingOrchestrator(dispatcher, idempotency),
    inject: [OPERATION_DISPATCHER, IDEMPOTENCY_SERVICE],
  },
  {
    provide: OUTSTANDING_QUOTA_RESERVATIONS,
    useFactory: (): OutstandingQuotaReservationRegistry =>
      new OutstandingQuotaReservationRegistry(),
  },
  {
    provide: ADMISSION_GATE,
    inject: [
      GRADED_ADMISSION,
      CONCURRENCY_LIMITER,
      OPERATION_SUSPENSION,
      OPERATION_SUSPENSION_REFUSAL_RECORDER,
    ],
    useFactory: (
      admission: GradedAdmissionPort,
      concurrencyLimiter: ConcurrencyLimiterPort,
      operationSuspension: OperationSuspensionPort,
      recordSuspensionRefusal: OperationSuspensionRefusalRecorder,
    ): AdmissionGatePort =>
      createAdmissionGate({
        admission,
        concurrencyLimiter,
        operationSuspension,
        recordSuspensionRefusal,
      }),
  },
  {
    provide: GRADED_PIPELINE_ENGINE,
    inject: [
      GRADING_ORCHESTRATOR,
      METERING_FINALIZER,
      ADMISSION_GATE,
      IDEMPOTENCY_SERVICE,
      OUTSTANDING_QUOTA_RESERVATIONS,
    ],
    useFactory: (
      orchestrator: GradingOrchestratorPort,
      finalizer: MeteringFinalizerPort,
      gate: AdmissionGatePort,
      idempotency: IdempotencyServicePort,
      reservations: OutstandingQuotaReservationsPort,
    ): GradedPipelineEnginePort =>
      new GradedPipelineEngine(
        orchestrator,
        finalizer,
        gate,
        idempotency,
        reservations,
      ),
  },
];
