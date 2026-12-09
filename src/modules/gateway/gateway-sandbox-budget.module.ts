import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import {
  SANDBOX_DISPATCH_BUDGET,
  type SandboxDispatchBudgetPort,
} from '@/modules/gateway/admission/application/sandbox-dispatch-budget.port';
import {
  PostgresSandboxDispatchBudget,
  releaseSandboxDispatchReservations,
} from '@/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget';
import {
  CONTROL_PLANE_PRISMA_CLIENT,
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { RELEASE_SANDBOX_DISPATCH_RESERVATIONS } from './public/sandbox-dispatch-budget';

export function selectSandboxOrganizationPolicyReader(
  scope: ConfigType<typeof appConfig>['AIHUB_RUNTIME_DATABASE_SCOPE'],
  controlPlaneWriter: PrismaClientHolder,
  controlPlaneRead: PrismaClientHolder,
): PrismaClientHolder['prisma'] {
  return scope === 'sandbox'
    ? controlPlaneRead.prisma
    : controlPlaneWriter.prisma;
}

@Module({
  imports: [RuntimeConfigurationModule, PersistenceModule],
  providers: [
    {
      provide: SANDBOX_DISPATCH_BUDGET,
      inject: [
        RUNTIME_PRISMA_CLIENT,
        CONTROL_PLANE_PRISMA_CLIENT,
        CONTROL_PLANE_READ_PRISMA_CLIENT,
        appConfig.KEY,
      ],
      useFactory: (
        runtime: PrismaClientHolder,
        controlPlaneWriter: PrismaClientHolder,
        controlPlaneRead: PrismaClientHolder,
        configuration: ConfigType<typeof appConfig>,
      ): SandboxDispatchBudgetPort =>
        new PostgresSandboxDispatchBudget(
          runtime.prisma,
          undefined,
          {
            organizationId: configuration.AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID,
            approvedMonth: configuration.AIHUB_SANDBOX_TRIAL_APPROVED_MONTH,
          },
          {
            accountMonthlyLimit:
              configuration.AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT,
            environmentMonthlyLimit:
              configuration.AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT,
            standingMonthlyReserve:
              configuration.AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE,
            organizationPolicyReader: selectSandboxOrganizationPolicyReader(
              configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
              controlPlaneWriter,
              controlPlaneRead,
            ),
          },
        ),
    },
    {
      provide: RELEASE_SANDBOX_DISPATCH_RESERVATIONS,
      useValue: releaseSandboxDispatchReservations,
    },
  ],
  exports: [SANDBOX_DISPATCH_BUDGET, RELEASE_SANDBOX_DISPATCH_RESERVATIONS],
})
export class GatewaySandboxBudgetModule {}
