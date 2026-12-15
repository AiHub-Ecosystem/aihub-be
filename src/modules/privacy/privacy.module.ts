import { Module } from '@nestjs/common';

import {
  CONTROL_PLANE_PRISMA_CLIENT,
  type PrismaClientHolder,
} from '@/modules/persistence/infrastructure/persistence-client';
import {
  END_USER_ERASURE_FENCE,
  type EndUserErasureFencePort,
} from './application/end-user-erasure-fence.port';
import { PostgresEndUserErasureRepository } from './infrastructure/postgres-end-user-erasure.repository';

@Module({
  providers: [
    {
      provide: END_USER_ERASURE_FENCE,
      inject: [CONTROL_PLANE_PRISMA_CLIENT],
      useFactory: (controlPlane: PrismaClientHolder): EndUserErasureFencePort =>
        new PostgresEndUserErasureRepository(controlPlane.prisma),
    },
  ],
  exports: [END_USER_ERASURE_FENCE],
})
export class PrivacyModule {}
