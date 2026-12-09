import { Global, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import {
  SANDBOX_TRIAL_DISPATCH_AUTHORIZATION,
  type TrialDispatchAuthorization,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import {
  CONTROL_PLANE_PRISMA_CLIENT,
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  PersistenceModule,
  type PrismaClientHolder,
} from '@/modules/persistence/persistence.module';
import { authorizeTrialDispatch } from './application/authorize-trial-dispatch';
import { readTrialDispatchKey } from './infrastructure/read-trial-dispatch-key';

// Identity imports Gateway for Sandbox budgets. Publish its implementation
// without reversing that dependency.
@Global()
@Module({
  imports: [RuntimeConfigurationModule, PersistenceModule],
  providers: [
    {
      provide: SANDBOX_TRIAL_DISPATCH_AUTHORIZATION,
      inject: [
        CONTROL_PLANE_PRISMA_CLIENT,
        CONTROL_PLANE_READ_PRISMA_CLIENT,
        appConfig.KEY,
      ],
      useFactory: (
        controlPlaneWriter: PrismaClientHolder,
        controlPlaneRead: PrismaClientHolder,
        configuration: ConfigType<typeof appConfig>,
      ): TrialDispatchAuthorization =>
        authorizeTrialDispatch(
          readTrialDispatchKey(
            configuration.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox'
              ? controlPlaneRead.prisma
              : controlPlaneWriter.prisma,
          ),
          configuration.AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID,
          configuration.AIHUB_SANDBOX_TRIAL_APPROVED_MONTH,
        ),
    },
  ],
  exports: [SANDBOX_TRIAL_DISPATCH_AUTHORIZATION],
})
export class SandboxTrialDispatchModule {}
