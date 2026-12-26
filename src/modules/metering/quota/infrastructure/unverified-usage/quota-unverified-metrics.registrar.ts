import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { PostgresQuotaUnverifiedRepository } from '@/modules/metering/quota/infrastructure/unverified-usage/postgres-quota-unverified.repository';
import { setQuotaUnverifiedSource } from '@/modules/metering/quota/infrastructure/unverified-usage/quota-unverified-metrics';

@Injectable()
export class QuotaUnverifiedMetricsRegistrar
  implements OnModuleInit, OnModuleDestroy
{
  constructor(private readonly repository: PostgresQuotaUnverifiedRepository) {}

  onModuleInit(): void {
    setQuotaUnverifiedSource(async () => this.repository.countRecent());
  }

  onModuleDestroy(): void {
    setQuotaUnverifiedSource(undefined);
  }
}
