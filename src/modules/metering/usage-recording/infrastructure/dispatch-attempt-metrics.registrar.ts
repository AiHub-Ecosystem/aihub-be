import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { PostgresDispatchAttemptRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-dispatch-attempt.repository';
import { setDispatchAttemptUnresolvedSource } from './dispatch-attempt-metrics';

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
