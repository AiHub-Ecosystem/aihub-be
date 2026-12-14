import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { PostgresUnmeteredResultRecoveryRepository } from '@/modules/metering/usage-recording/infrastructure/postgres/postgres-unmetered-result-recovery.repository';
import { setUnmeteredResultsSource } from '@/modules/metering/usage-recording/infrastructure/unmetered-results-metrics';

@Injectable()
export class UnmeteredResultRecoveryMetricsRegistrar
  implements OnModuleInit, OnModuleDestroy
{
  constructor(
    private readonly repository: PostgresUnmeteredResultRecoveryRepository,
  ) {}

  onModuleInit(): void {
    setUnmeteredResultsSource(async () => {
      const counts = await this.repository.countUnmeteredByReason(new Date());
      return [
        { reason: 'closed_month' as const, count: counts.closedMonth },
        {
          reason: 'write_failed_after_1h' as const,
          count: counts.writeFailedAfter1h,
        },
        {
          reason: 'expiring_without_usage' as const,
          count: counts.expiringWithoutUsage,
        },
      ];
    });
  }

  onModuleDestroy(): void {
    setUnmeteredResultsSource(undefined);
  }
}
