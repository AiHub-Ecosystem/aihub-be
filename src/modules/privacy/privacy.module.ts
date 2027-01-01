import { Module } from '@nestjs/common';

import {
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  type PrismaClientHolder,
} from '@/modules/persistence/persistence.module';
import {
  END_USER_ERASURE_FENCE,
  type EndUserErasureFencePort,
} from './application/end-user-erasure-fence.port';
import type {
  EndUserErasureRequestsPort,
  OrganizationErasureAccess,
} from './application/end-user-erasure-requests.port';
import { PostgresEndUserErasureRepository } from './infrastructure/postgres-end-user-erasure.repository';

@Module({
  providers: [
    {
      // The workflow lives in the Production control plane for both tiers. The
      // Sandbox control-plane client points at Sandbox's own database, where no
      // workflow is ever written, so the fence reads through the shared login.
      provide: END_USER_ERASURE_FENCE,
      inject: [CONTROL_PLANE_READ_PRISMA_CLIENT],
      useFactory: (controlPlane: PrismaClientHolder): EndUserErasureFencePort =>
        new PostgresEndUserErasureRepository(controlPlane.prisma),
    },
  ],
  exports: [END_USER_ERASURE_FENCE],
})
export class PrivacyModule {}

export function createEndUserErasureRequests(
  controlPlane: PrismaClientHolder,
  organizationAccess: OrganizationErasureAccess,
): EndUserErasureRequestsPort {
  return new PostgresEndUserErasureRepository(
    controlPlane.prisma,
    organizationAccess,
  );
}
