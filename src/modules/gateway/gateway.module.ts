import { Module } from '@nestjs/common';

import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import { CONCURRENCY_LIMITER } from '@/modules/gateway/admission/application/concurrency-limiter.port';
import { GRADED_ADMISSION } from '@/modules/gateway/admission/application/graded-admission.port';
import {
  OPERATION_SUSPENSION,
  OPERATION_SUSPENSION_REFUSAL_RECORDER,
} from '@/modules/gateway/admission/application/operation-suspension.port';
import {
  CAPACITY_REFUSAL_RECORDER,
  PROCESS_PRESSURE,
} from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { RATE_LIMITER } from '@/modules/gateway/admission/application/rate-limiter.port';
import { SHEDDING_LEVEL } from '@/modules/gateway/admission/application/shedding/shedding-level.port';
import { SheddingGovernorScheduler } from '@/modules/gateway/admission/infrastructure/shedding/shedding-governor.scheduler';
import { RateLimitGuard } from '@/modules/gateway/admission/presentation/rate-limit.guard';
import { OPERATION_DISPATCHER } from '@/modules/gateway/dispatch/application/dispatcher/operation-dispatcher.port';
import { DOWNSTREAM_RETRY_BUDGET } from '@/modules/gateway/dispatch/application/policy/downstream-retry-budget.port';
import { DownstreamHttpClient } from '@/modules/gateway/dispatch/infrastructure/http/downstream-http.client';
import { GRADED_PIPELINE_ENGINE } from '@/modules/gateway/graded-request/application/graded-pipeline.port';
import { GRADING_ORCHESTRATOR } from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import { OUTSTANDING_QUOTA_RESERVATIONS } from '@/modules/gateway/graded-request/application/outstanding-quota-reservations';
import { SuccessEnvelopeInterceptor } from '@/modules/gateway/graded-request/presentation/success-envelope.interceptor';
import { IdempotencyModule } from '@/modules/idempotency/idempotency.module';
import { MeteringModule } from '@/modules/metering/metering.module';
import { PersistenceModule } from '@/modules/persistence/persistence.module';
import { SecretsModule } from '@/modules/secrets/secrets.module';

import { GatewaySandboxBudgetModule } from './gateway-sandbox-budget.module';
import { GATEWAY_PROVIDERS } from './infrastructure/gateway.providers';
import { GATEWAY_REDIS_READINESS } from './public/redis-readiness';

export { PRODUCTION_ADAPTERS } from './infrastructure/gateway.providers';

@Module({
  imports: [
    RuntimeConfigurationModule,
    SecretsModule,
    IdempotencyModule,
    MeteringModule,
    PersistenceModule,
    GatewaySandboxBudgetModule,
  ],
  providers: [...GATEWAY_PROVIDERS, SuccessEnvelopeInterceptor, RateLimitGuard],
  exports: [
    GATEWAY_REDIS_READINESS,
    GatewaySandboxBudgetModule,
    DOWNSTREAM_RETRY_BUDGET,
    OPERATION_DISPATCHER,
    GRADING_ORCHESTRATOR,
    GRADED_PIPELINE_ENGINE,
    OUTSTANDING_QUOTA_RESERVATIONS,
    OPERATION_SUSPENSION,
    OPERATION_SUSPENSION_REFUSAL_RECORDER,
    DownstreamHttpClient,
    RATE_LIMITER,
    GRADED_ADMISSION,
    RateLimitGuard,
    SuccessEnvelopeInterceptor,
    CONCURRENCY_LIMITER,
    SHEDDING_LEVEL,
    PROCESS_PRESSURE,
    CAPACITY_REFUSAL_RECORDER,
    SheddingGovernorScheduler,
  ],
})
export class GatewayModule {}
