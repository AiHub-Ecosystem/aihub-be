import { internalError } from '@/common/errors/app-error';
import {
  type JavaScriptValue,
  type OrganizationTransactionClient,
  type PostgresRawParameter,
  type PostgresRawRow,
  type PrismaClient,
  type PrismaTransactionClient,
  type RawRowCodecs,
  executeRaw,
  isRowlessWrite,
  postgresError,
  queryRawRows,
} from '@/modules/persistence/persistence.module';

export type ErasureSqlClient =
  | Pick<PrismaClient, 'raw' | 'query' | 'execute'>
  | Pick<PrismaTransactionClient, 'raw' | 'query' | 'execute'>
  | OrganizationTransactionClient;
/** A non-terminal workflow is the subject's admission fence in both tiers (#2259 D2); action_required keeps it mid-erasure. */
export const FENCED_STATUSES = "('in_progress', 'action_required')";

export async function queryRows<T extends object = PostgresRawRow>(
  client: ErasureSqlClient,
  text: string,
  values: readonly PostgresRawParameter[],
  returnsRow?: RawRowCodecs,
): Promise<readonly T[]> {
  try {
    if (isRowlessWrite(text)) {
      await executeRaw(client, text, values);
      return [];
    }
    if (returnsRow === undefined) {
      throw internalError('End-user erasure raw row codecs are required');
    }
    return await queryRawRows<T>(client, text, values, returnsRow);
  } catch (error) {
    return Promise.reject(postgresError(error as JavaScriptValue));
  }
}
