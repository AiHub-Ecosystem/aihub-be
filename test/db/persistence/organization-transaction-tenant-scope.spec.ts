import {
  createPrismaClient,
  organizationTransaction,
} from '@/modules/persistence/persistence.module';
import type { Prisma } from '@prisma-client/client';

import { testDatabaseUrl } from '../shared/database';

type TenantObservation = {
  readonly pid: number;
  readonly organization: string | null;
};

type ObservationClient = Pick<Prisma.TransactionClient, '$queryRawUnsafe'>;

const OBSERVE_TENANT_SQL = `
  SELECT pg_backend_pid() AS pid,
         NULLIF(current_setting('aihub.organization_id', true), '') AS organization
`;

async function observe(client: ObservationClient): Promise<TenantObservation> {
  const [row] =
    await client.$queryRawUnsafe<TenantObservation[]>(OBSERVE_TENANT_SQL);
  if (row === undefined) throw new Error('no observation row');
  return row;
}

describe('Organization transaction tenant setting (ADR-0109)', () => {
  it('reuses one PostgreSQL connection across Organization transactions without carrying the tenant into the next one', async () => {
    const holder = createPrismaClient('integration-test', testDatabaseUrl(), {
      max: 1,
    });
    try {
      const first = await organizationTransaction(
        holder.prisma,
        'org_first',
        observe,
      );
      expect(first.organization).toBe('org_first');

      // The pool holds one connection, so this observes the connection the
      // committed Organization transaction just returned.
      const between = await observe(holder.prisma);
      expect(between).toEqual({ pid: first.pid, organization: null });

      const second = await organizationTransaction(
        holder.prisma,
        'org_second',
        observe,
      );
      expect(second).toEqual({ pid: first.pid, organization: 'org_second' });

      const after = await observe(holder.prisma);
      expect(after).toEqual({ pid: first.pid, organization: null });
    } finally {
      await holder.close();
    }
  });
});
