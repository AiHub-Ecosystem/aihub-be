import type { ListInternalApiKeyIds } from '@/modules/metering/billing/application/internal-api-keys.port';
import type { Prisma } from '@prisma-client/client';

/** Identity's internal-key ids for the billing statement (#2656). */
export const listInternalApiKeyIds: ListInternalApiKeyIds<
  Prisma.TransactionClient
> = async (client) => {
  const keys = await client.apiKey.findMany({
    where: { internal: true },
    select: { id: true },
  });
  return keys.map((key) => key.id);
};
