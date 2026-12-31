import type { ListInternalApiKeyIds } from '@/modules/metering/billing/application/internal-api-keys.port';
import type { PrismaTransactionClient } from '@/modules/persistence/persistence.module';

/** Identity's internal-key ids for the billing statement (#2656). */
export const listInternalApiKeyIds: ListInternalApiKeyIds<
  PrismaTransactionClient
> = async (client) => {
  const keys = await client.orm.public.ApiKey.where({ internal: true })
    .select('id')
    .all();
  return keys.map((key) => key.id);
};
