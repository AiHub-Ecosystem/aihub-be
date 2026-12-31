import type { DefaultModelRow } from '@prisma/orm-postgres/orm-client';
import postgres from '@prisma/orm-postgres/runtime';
import postgresStatic, { contractFromJson } from '@prisma/orm-postgres/static';
import type { Pool } from 'pg';

import type { Contract } from '@prisma-client/contract';
import contractJson from '@prisma-client/contract.json';

const contract = contractFromJson<Contract>(contractJson);
export const PRISMA_SQL = postgresStatic({ contract }).sql;

export type PrismaClient = ReturnType<typeof postgres<Contract>>;
export type PrismaTransactionClient = Parameters<
  Parameters<PrismaClient['transaction']>[0]
>[0];
export type UserAvatar = DefaultModelRow<Contract, 'UserAvatar'>;
export type WritingChartUpload = DefaultModelRow<
  Contract,
  'WritingChartUpload'
>;

export function createPrismaRuntime(pool: Pool): PrismaClient {
  return postgres({ contract, pg: pool });
}
