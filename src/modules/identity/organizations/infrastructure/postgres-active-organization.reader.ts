import type { PrismaClient } from '@prisma-client/client';

import { identityTransaction } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

/** Reads whether an Organization exists and is active (ADR-0044). */
export class PostgresActiveOrganizationReader {
  constructor(private readonly client: PrismaClient) {}

  async isActive(organizationId: string): Promise<boolean> {
    return identityTransaction(this.client, organizationId, async (tx) => {
      const found = await tx.organization.findFirst({
        where: { id: organizationId, status: 'active' },
        select: { id: true },
      });
      return found !== null;
    });
  }
}
