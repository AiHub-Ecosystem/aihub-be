import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { setDispatchAttemptUnresolvedSource } from '@/common/observability/metrics/metrics';
import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';

@Injectable()
export class DispatchAttemptMetricsRegistrar
  implements OnModuleInit, OnModuleDestroy
{
  constructor(private readonly repository: PostgresDispatchAttemptRepository) {}

  onModuleInit(): void {
    setDispatchAttemptUnresolvedSource(async () =>
      this.repository.getUnresolvedByOperation(),
    );
  }

  onModuleDestroy(): void {
    setDispatchAttemptUnresolvedSource(undefined);
  }
}
